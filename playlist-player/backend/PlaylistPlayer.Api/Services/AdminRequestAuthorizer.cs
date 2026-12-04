using System.Net;
using System.Net.Sockets;
using System.Security.Cryptography;
using System.Text;

namespace PlaylistPlayer.Api.Services;

// Decides whether a request may change player state. Allowed when the client is on
// loopback/RFC1918, or when it presents the PLAYER_ADMIN_KEY in X-Admin-Key.
// X-Forwarded-For is trusted only when the immediate peer is loopback (local Caddy), and the
// right-most entry is used; any unparseable entry rejects the request as untrusted.
public static class AdminRequestAuthorizer
{
    public const string AdminKeyHeader = "X-Admin-Key";
    public const string AdminKeyConfigName = "PLAYER_ADMIN_KEY";

    public static bool IsAuthorized(HttpContext context, IConfiguration configuration)
    {
        return HasValidAdminKey(context, configuration) || IsTrustedNetworkClient(context);
    }

    private static bool HasValidAdminKey(HttpContext context, IConfiguration configuration)
    {
        var configuredKey = configuration[AdminKeyConfigName];
        if (string.IsNullOrWhiteSpace(configuredKey))
            return false;

        if (!context.Request.Headers.TryGetValue(AdminKeyHeader, out var provided))
            return false;

        var providedKey = provided.ToString();
        if (string.IsNullOrWhiteSpace(providedKey))
            return false;

        // Hash both values so the comparison does not leak the configured key's length.
        return CryptographicOperations.FixedTimeEquals(
            SHA256.HashData(Encoding.UTF8.GetBytes(providedKey)),
            SHA256.HashData(Encoding.UTF8.GetBytes(configuredKey)));
    }

    private static bool IsTrustedNetworkClient(HttpContext context)
    {
        var clientIp = GetClientIp(context);
        return clientIp != null && IsLoopbackOrPrivate(clientIp);
    }

    // Returns null when the client cannot be determined, which callers treat as untrusted.
    public static IPAddress? GetClientIp(HttpContext context)
    {
        var peer = context.Connection.RemoteIpAddress;
        if (peer == null)
            return null;

        peer = Normalize(peer);
        if (!IPAddress.IsLoopback(peer))
            return peer;

        var forwardedFor = context.Request.Headers["X-Forwarded-For"];
        if (forwardedFor.Count == 0)
            return peer;

        var entries = string.Join(',', forwardedFor.ToArray())
            .Split(',', StringSplitOptions.RemoveEmptyEntries | StringSplitOptions.TrimEntries);
        if (entries.Length == 0)
            return peer;

        // Every entry must be a valid address, otherwise the header is malformed or forged.
        var parsed = new IPAddress[entries.Length];
        for (var i = 0; i < entries.Length; i++)
        {
            if (!TryParseForwardedAddress(entries[i], out parsed[i]))
                return null;
        }

        // Use the right-most entry: the one appended by the nearest proxy. Client-supplied
        // entries are prepended to the left and cannot spoof it. Caddy writes a single entry.
        return Normalize(parsed[^1]);
    }

    private static bool TryParseForwardedAddress(string value, out IPAddress address)
    {
        if (IPAddress.TryParse(value, out var parsed))
        {
            address = parsed;
            return true;
        }

        if (IPEndPoint.TryParse(value, out var endpoint))
        {
            address = endpoint.Address;
            return true;
        }

        address = IPAddress.None;
        return false;
    }

    private static IPAddress Normalize(IPAddress address)
    {
        return address.IsIPv4MappedToIPv6 ? address.MapToIPv4() : address;
    }

    private static bool IsLoopbackOrPrivate(IPAddress address)
    {
        if (IPAddress.IsLoopback(address))
            return true;

        if (address.AddressFamily != AddressFamily.InterNetwork)
            return false;

        var bytes = address.GetAddressBytes();
        return bytes[0] == 10
            || (bytes[0] == 172 && bytes[1] >= 16 && bytes[1] <= 31)
            || (bytes[0] == 192 && bytes[1] == 168);
    }
}

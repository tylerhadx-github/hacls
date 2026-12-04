namespace AudioAnalyzer.Api.Models;

/// <summary>A single note or hit in the audio: when it starts, how strong it is, and roughly how high it is.</summary>
public class Onset
{
    public double Time { get; set; }

    /// <summary>0-100, relative to the loudest onset in the song.</summary>
    public int Strength { get; set; }

    /// <summary>Dominant frequency in Hz (0 when it could not be estimated), measured 35 ms after the onset. Read by the Piano keys visual concept (with <see cref="PitchConfidence" />) and by the Pulse Lock extractor.</summary>
    public double PitchHz { get; set; }

    /// <summary>
    /// Spectral prominence confidence of <see cref="PitchHz"/> in [0, 1] (null when an analysis predates this field).
    /// Higher values indicate a clean tonal pitch (e.g. solo piano); lower values indicate dense polyphony or noise.
    /// </summary>
    public double? PitchConfidence { get; set; }

    // Per-band onset strengths (0-100), additive and optional. Each is the positive log spectral flux of one
    // frequency band at this onset's frame, divided by that band's LOCAL adaptive floor (about +-2 s), so a quiet
    // bell intro is not scored against the loud chorus. Unlike Strength they are NOT relative to the loudest onset
    // of the song. Bands (2048-point FFT bins): bass 20-250 Hz, mid 250-2000 Hz, high 2000-8000 Hz. Null when an
    // analysis predates these fields; consumers fall back to Strength.
    public int? BassStrength { get; set; }

    public int? MidStrength { get; set; }

    public int? HighStrength { get; set; }
}

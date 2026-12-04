# Stage 1: Build frontend
FROM node:20-alpine AS frontend-build
WORKDIR /app/frontend
COPY frontend/package*.json ./
RUN npm ci
COPY frontend/ .
RUN npm run build

# Stage 2: Build backend
FROM mcr.microsoft.com/dotnet/sdk:8.0 AS backend-build
WORKDIR /app/backend
COPY backend/PlaylistPlayer.Api/*.csproj ./PlaylistPlayer.Api/
RUN dotnet restore PlaylistPlayer.Api/PlaylistPlayer.Api.csproj
COPY backend/PlaylistPlayer.Api ./PlaylistPlayer.Api/
RUN dotnet build PlaylistPlayer.Api/PlaylistPlayer.Api.csproj -c Release -o /app/backend/out

# Stage 3: Runtime
FROM mcr.microsoft.com/dotnet/aspnet:8.0
WORKDIR /app

# Install curl for health checks
RUN apt-get update && apt-get install -y curl && rm -rf /var/lib/apt/lists/*

# Copy backend
COPY --from=backend-build /app/backend/out .

# Copy frontend
COPY --from=frontend-build /app/frontend/dist ./wwwroot

# Create directories for playlists, songs, and logs
# Songs and logs will be mounted as volumes
RUN mkdir -p /app/playlists /app/songs /app/logs

EXPOSE 5002

# Port will be configured via PORT environment variable in docker-compose
ENV ASPNETCORE_ENVIRONMENT=Production

ENTRYPOINT ["dotnet", "PlaylistPlayer.Api.dll"]


# Stage 1: Build Frontend
FROM node:20-alpine AS frontend-build

WORKDIR /app/frontend

# Copy Yarn 3 (Berry) manifest, lockfile, and config
COPY frontend/package.json frontend/yarn.lock frontend/.yarnrc.yml ./
COPY frontend/.yarn/ ./.yarn/

# Install dependencies with the Yarn version pinned in package.json "packageManager"
RUN corepack enable && yarn install --immutable

# Copy frontend source
COPY frontend/ ./

# Build frontend
RUN corepack enable && yarn build

# Stage 2: Build Backend
FROM mcr.microsoft.com/dotnet/sdk:8.0 AS backend-build

WORKDIR /app/backend

# Copy backend project file
COPY backend/AudioAnalyzer.Api/*.csproj ./AudioAnalyzer.Api/

# Restore dependencies
RUN dotnet restore ./AudioAnalyzer.Api/AudioAnalyzer.Api.csproj

# Copy backend source
COPY backend/AudioAnalyzer.Api/ ./AudioAnalyzer.Api/

# Build backend
RUN dotnet publish ./AudioAnalyzer.Api/AudioAnalyzer.Api.csproj -c Release -o /app/publish

# Stage 3: Runtime
FROM mcr.microsoft.com/dotnet/aspnet:8.0 AS runtime

WORKDIR /app

# Install audio processing dependencies
RUN apt-get update && apt-get install -y \
    libgdiplus \
    && rm -rf /var/lib/apt/lists/*

# Copy backend build
COPY --from=backend-build /app/publish .

# Copy frontend build to wwwroot
COPY --from=frontend-build /app/frontend/../backend/AudioAnalyzer.Api/wwwroot ./wwwroot

# Create uploads directory
RUN mkdir -p /app/uploads

# Expose port
EXPOSE 5000

# Set environment variables
ENV ASPNETCORE_URLS=http://+:5000
ENV ASPNETCORE_ENVIRONMENT=Production

# Run the application
ENTRYPOINT ["dotnet", "AudioAnalyzer.Api.dll"]


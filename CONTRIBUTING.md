# Contributing to Christmas Light Show Generator

Thank you for your interest in contributing! This document provides guidelines for contributing to the project.

## How to Contribute

1. **Fork the repository**
2. **Create a feature branch**: `git checkout -b feature/amazing-feature`
3. **Make your changes**
4. **Test your changes thoroughly**
5. **Commit your changes**: `git commit -m 'Add amazing feature'`
6. **Push to your fork**: `git push origin feature/amazing-feature`
7. **Open a Pull Request**

## Development Setup

### Prerequisites

- .NET 8.0 SDK
- Node.js 18+ and npm
- Docker (for testing deployment)
- Visual Studio Code or Visual Studio 2022 (recommended)

### Local Development

**Backend:**
```bash
cd backend/AudioAnalyzer.Api
dotnet restore
dotnet run
```

The API will be available at http://localhost:5000

**Frontend:**
```bash
cd frontend
npm install
npm run dev
```

The frontend will be available at http://localhost:5173

### Running Tests

```bash
# Backend tests (when implemented)
cd backend/AudioAnalyzer.Api.Tests
dotnet test

# Frontend tests (when implemented)
cd frontend
npm run test
```

## Code Style

### C# Backend

- Follow [Microsoft C# Coding Conventions](https://docs.microsoft.com/en-us/dotnet/csharp/fundamentals/coding-style/coding-conventions)
- Use meaningful variable and method names
- Add XML documentation comments for public APIs
- Keep methods focused and single-purpose
- Use async/await for I/O operations

Example:
```csharp
/// <summary>
/// Analyzes an audio file and returns timeline data
/// </summary>
/// <param name="filePath">Path to the audio file</param>
/// <returns>Audio analysis result with timeline points</returns>
public async Task<AudioAnalysisResult> AnalyzeAudioAsync(string filePath)
{
    // Implementation
}
```

### Vue/TypeScript Frontend

- Follow [Vue 3 Style Guide](https://vuejs.org/style-guide/)
- Use TypeScript for type safety
- Use composition API with `<script setup>`
- Keep components focused and reusable
- Use Pinia for state management

Example:
```typescript
// Use meaningful prop names with types
interface Props {
  audioFile: File;
  isAnalyzing: boolean;
}

const props = defineProps<Props>();
const emit = defineEmits<{
  analyzed: [result: AudioAnalysisResult];
}>();
```

## Project Structure

```
audioanalyzer/
├── backend/              # ASP.NET Core API
│   └── AudioAnalyzer.Api/
│       ├── Controllers/  # API endpoints
│       ├── Services/     # Business logic
│       └── Models/       # Data models
├── frontend/            # Vue 3 application
│   └── src/
│       ├── components/  # Vue components
│       ├── stores/      # Pinia stores
│       ├── services/    # API clients
│       └── types/       # TypeScript types
└── docs/               # Documentation
```

## Adding New Features

### Backend Features

1. Create service classes in `Services/`
2. Add controllers in `Controllers/`
3. Update models in `Models/`
4. Register services in `Program.cs`
5. Update API documentation

### Frontend Features

1. Create components in `components/`
2. Add store logic in `stores/`
3. Update types in `types/models.ts`
4. Add routing if needed
5. Update documentation

## Testing Guidelines

- Write unit tests for business logic
- Write integration tests for API endpoints
- Test edge cases and error conditions
- Ensure audio analysis works with various file formats
- Test UI components with different screen sizes

## Pull Request Process

1. **Update Documentation**: Ensure README and other docs reflect your changes
2. **Add Tests**: Include tests for new functionality
3. **Update Changelog**: Add entry to CHANGELOG.md (if exists)
4. **Describe Changes**: Write clear PR description with:
   - What changed
   - Why it changed
   - How to test it
5. **Link Issues**: Reference related issues/features
6. **Request Review**: Tag maintainers for review

## Feature Requests

Have an idea? Open an issue with:
- Clear description of the feature
- Use case / problem it solves
- Proposed implementation (optional)
- Any relevant examples or mockups

## Bug Reports

Found a bug? Open an issue with:
- Clear description of the bug
- Steps to reproduce
- Expected behavior
- Actual behavior
- Environment details (OS, Docker version, etc.)
- Logs or error messages
- Screenshots if relevant

## Areas We Need Help

- [ ] Unit and integration tests
- [ ] Performance optimization for large audio files
- [ ] Support for more light types
- [ ] Real-time preview on actual lights
- [ ] Save/load project functionality
- [ ] Multiple song playlist support
- [ ] Improved beat detection algorithm
- [ ] Mobile responsive design improvements
- [ ] Documentation improvements
- [ ] Accessibility improvements

## Code Review

All submissions require review. We look for:
- Code quality and maintainability
- Test coverage
- Documentation updates
- Performance implications
- Security considerations
- User experience

## Community

- Be respectful and inclusive
- Help others learn and grow
- Share knowledge and experiences
- Celebrate contributions

## License

By contributing, you agree that your contributions will be licensed under the MIT License.

## Questions?

Feel free to open an issue for any questions about contributing!

Thank you for making Christmas lights more awesome! 🎄✨


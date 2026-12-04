namespace AudioAnalyzer.Api.Models;

public class AudioAnalysisResult
{
    public double Duration { get; set; }
    public int Bpm { get; set; }
    public List<TimelinePoint> Timeline { get; set; } = new();
    public List<Section> Sections { get; set; } = new();
    public List<Onset> Onsets { get; set; } = new();
}

public class Section
{
    public string Id { get; set; } = Guid.NewGuid().ToString();
    public double StartTime { get; set; }
    public double EndTime { get; set; }
    public string SectionType { get; set; } = "unknown"; // intro, verse, chorus, bridge, outro
    public double SimilarityScore { get; set; }
    public bool IsRepeating { get; set; }
    public string Label { get; set; } = "";
}


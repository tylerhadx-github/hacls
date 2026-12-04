namespace AudioAnalyzer.Api.Models;

public class TimelinePoint
{
    public double Time { get; set; }
    public bool Beat { get; set; }
    public int Bass { get; set; }
    public int Mid { get; set; }
    public int High { get; set; }
    public int Volume { get; set; }
}


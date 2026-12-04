using NAudio.Wave;
using NAudio.Dsp;
using AudioAnalyzer.Api.Models;

namespace AudioAnalyzer.Api.Services;

public class AudioAnalysisService
{
    private readonly BeatDetectionService _beatDetectionService;
    private const int TimeResolutionMs = 50; // Higher resolution for per-light scripts - 20 points per second for better synchronization
    private const int MaxDurationSeconds = 300; // 5 minutes
    
    public AudioAnalysisService(BeatDetectionService beatDetectionService)
    {
        _beatDetectionService = beatDetectionService;
    }
    
    public async Task<AudioAnalysisResult> AnalyzeAudioAsync(string filePath)
    {
        using var reader = new AudioFileReader(filePath);
        
        var duration = reader.TotalTime.TotalSeconds;
        if (duration > MaxDurationSeconds)
        {
            throw new InvalidOperationException($"Audio file is too long. Maximum duration is {MaxDurationSeconds} seconds.");
        }
        
        // Read all audio samples
        var audioSamples = await ReadAllSamplesAsync(reader);
        var sampleRate = reader.WaveFormat.SampleRate;
        
        // Detect beats
        var beats = _beatDetectionService.DetectBeats(audioSamples, sampleRate);
        var onsets = _beatDetectionService.DetectOnsets(audioSamples, sampleRate);
        var bpm = _beatDetectionService.DetectTempo(onsets, duration);
        if (bpm == 0)
        {
            bpm = _beatDetectionService.DetectBpm(beats, duration);
        }
        
        // Analyze frequency bands and create timeline
        var timeline = await AnalyzeTimelineAsync(audioSamples, sampleRate, beats, duration);
        
        // Detect sections
        var sections = DetectSections(timeline, duration);
        
        return new AudioAnalysisResult
        {
            Duration = duration,
            Bpm = bpm,
            Timeline = timeline,
            Sections = sections,
            Onsets = onsets
        };
    }
    
    private Task<float[]> ReadAllSamplesAsync(AudioFileReader reader)
    {
        var samples = new List<float>();
        // One second of audio, always a whole number of sample frames (an odd rate such as 11025 Hz in stereo needs an even count)
        var buffer = new float[reader.WaveFormat.SampleRate * Math.Max(1, reader.WaveFormat.Channels)];
        int samplesRead;
        
        while ((samplesRead = reader.Read(buffer, 0, buffer.Length)) > 0)
        {
            // Convert to mono if stereo
            if (reader.WaveFormat.Channels == 2)
            {
                for (int i = 0; i < samplesRead; i += 2)
                {
                    samples.Add((buffer[i] + buffer[i + 1]) / 2);
                }
            }
            else
            {
                for (int i = 0; i < samplesRead; i++)
                {
                    samples.Add(buffer[i]);
                }
            }
        }
        
        return Task.FromResult(samples.ToArray());
    }
    
    private async Task<List<TimelinePoint>> AnalyzeTimelineAsync(
        float[] audioSamples, 
        int sampleRate, 
        List<double> beats, 
        double duration)
    {
        var timeline = new List<TimelinePoint>();
        var timeStep = TimeResolutionMs / 1000.0;
        var fftLength = 1024;
        var hopSize = (int)(sampleRate * timeStep);
        
        var frameCount = (int)Math.Ceiling(duration / timeStep);
        
        // Each beat marks only its nearest frame so a beat fires once
        var beatFrames = new HashSet<int>();
        foreach (var beatTime in beats)
        {
            if (beatTime < 0 || beatTime >= duration)
                continue;
            
            var frame = (int)Math.Round(beatTime / timeStep);
            beatFrames.Add(Math.Min(frame, frameCount - 1));
        }
        
        for (var frameIndex = 0; frameIndex < frameCount; frameIndex++)
        {
            var time = frameIndex * timeStep;
            var sampleIndex = (int)(time * sampleRate);
            var isBeat = beatFrames.Contains(frameIndex);
            
            // Analyze frequency bands
            var (bass, mid, high, volume) = AnalyzeFrequencyBands(
                audioSamples, 
                sampleIndex, 
                fftLength, 
                sampleRate
            );
            
            timeline.Add(new TimelinePoint
            {
                Time = Math.Round(time, 2),
                Beat = isBeat,
                Bass = bass,
                Mid = mid,
                High = high,
                Volume = volume
            });
        }
        
        return await Task.FromResult(timeline);
    }
    
    private (int bass, int mid, int high, int volume) AnalyzeFrequencyBands(
        float[] audioSamples, 
        int startIndex, 
        int fftLength, 
        int sampleRate)
    {
        if (startIndex + fftLength > audioSamples.Length)
        {
            return (0, 0, 0, 0);
        }
        
        var fftBuffer = new Complex[fftLength];
        var rms = 0.0;
        
        // Apply Hann window and calculate RMS
        for (int i = 0; i < fftLength; i++)
        {
            var window = 0.5 * (1 - Math.Cos(2 * Math.PI * i / fftLength));
            var sample = audioSamples[startIndex + i];
            fftBuffer[i].X = (float)(sample * window);
            fftBuffer[i].Y = 0;
            rms += sample * sample;
        }
        
        rms = Math.Sqrt(rms / fftLength);
        
        // Perform FFT
        FastFourierTransform.FFT(true, (int)Math.Log2(fftLength), fftBuffer);
        
        // Calculate frequency band energies
        var bassEnergy = 0.0;
        var midEnergy = 0.0;
        var highEnergy = 0.0;
        
        var freqPerBin = sampleRate / (double)fftLength;
        
        for (int i = 0; i < fftLength / 2; i++)
        {
            var freq = i * freqPerBin;
            var magnitude = Math.Sqrt(fftBuffer[i].X * fftBuffer[i].X + fftBuffer[i].Y * fftBuffer[i].Y);
            
            if (freq >= 20 && freq < 250)
            {
                bassEnergy += magnitude;
            }
            else if (freq >= 250 && freq < 2000)
            {
                midEnergy += magnitude;
            }
            else if (freq >= 2000 && freq < 20000)
            {
                highEnergy += magnitude;
            }
        }
        
        // Normalize to 0-100 scale
        var maxEnergy = Math.Max(Math.Max(bassEnergy, midEnergy), highEnergy);
        if (maxEnergy > 0)
        {
            bassEnergy = (bassEnergy / maxEnergy) * 100;
            midEnergy = (midEnergy / maxEnergy) * 100;
            highEnergy = (highEnergy / maxEnergy) * 100;
        }
        
        var volume = Math.Min(100, (int)(rms * 500)); // Scale RMS to 0-100
        
        return (
            (int)Math.Round(bassEnergy),
            (int)Math.Round(midEnergy),
            (int)Math.Round(highEnergy),
            volume
        );
    }
    
    private List<Section> DetectSections(List<TimelinePoint> timeline, double duration)
    {
        var sections = new List<Section>();
        
        if (timeline.Count < 20) // Need at least 10 seconds of data
        {
            return sections;
        }
        
        // Create feature vectors for each time window (2-4 seconds)
        const double windowSize = 3.0; // 3 second windows
        const double stepSize = 1.0; // 1 second steps
        const double minSimilarity = 0.70; // 70% similarity threshold
        
        var windows = new List<(double startTime, double endTime, double[] features)>();
        
        // Extract feature vectors for each window
        for (double start = 0; start < duration - windowSize; start += stepSize)
        {
            var end = Math.Min(start + windowSize, duration);
            var features = ExtractWindowFeatures(timeline, start, end);
            if (features != null)
            {
                windows.Add((start, end, features));
            }
        }
        
        if (windows.Count < 2)
        {
            return sections;
        }
        
        // Find similar windows (repeating sections)
        var similarPairs = new List<(int i, int j, double similarity)>();
        
        for (int i = 0; i < windows.Count; i++)
        {
            for (int j = i + 1; j < windows.Count; j++)
            {
                var similarity = CalculateSimilarity(windows[i].features, windows[j].features);
                if (similarity >= minSimilarity)
                {
                    similarPairs.Add((i, j, similarity));
                }
            }
        }
        
        // Group similar windows into sections
        var processed = new HashSet<int>();
        var sectionGroups = new List<List<int>>();
        
        foreach (var (i, j, similarity) in similarPairs.OrderByDescending(p => p.similarity))
        {
            if (processed.Contains(i) || processed.Contains(j))
                continue;
            
            // Find existing group or create new one
            var group = sectionGroups.FirstOrDefault(g => g.Contains(i) || g.Contains(j));
            if (group == null)
            {
                group = new List<int> { i, j };
                sectionGroups.Add(group);
            }
            else
            {
                if (!group.Contains(i)) group.Add(i);
                if (!group.Contains(j)) group.Add(j);
            }
            
            processed.Add(i);
            processed.Add(j);
        }
        
        // Create sections from groups
        int verseNum = 1;
        int chorusNum = 1;
        
        foreach (var group in sectionGroups.OrderBy(g => windows[g[0]].startTime))
        {
            var groupWindows = group.Select(idx => windows[idx]).OrderBy(w => w.startTime).ToList();
            var sectionStart = groupWindows.First().startTime;
            var sectionEnd = groupWindows.Last().endTime;
            var avgSimilarity = similarPairs
                .Where(p => group.Contains(p.i) && group.Contains(p.j))
                .Select(p => p.similarity)
                .DefaultIfEmpty(0)
                .Average();
            
            // Determine section type based on position and characteristics
            string sectionType = "verse";
            string label = "";
            
            if (sectionStart < duration * 0.1)
            {
                sectionType = "intro";
                label = "Intro";
            }
            else if (sectionEnd > duration * 0.9)
            {
                sectionType = "outro";
                label = "Outro";
            }
            else
            {
                // Check if this is likely a chorus (usually louder, more energy)
                var sectionPoints = timeline.Where(p => p.Time >= sectionStart && p.Time <= sectionEnd).ToList();
                var avgVolume = sectionPoints.Any() ? sectionPoints.Average(p => p.Volume) : 0;
                var avgEnergy = sectionPoints.Any() ? sectionPoints.Average(p => (p.Bass + p.Mid + p.High) / 3.0) : 0;
                
                if (avgVolume > 60 && avgEnergy > 50 && group.Count >= 2)
                {
                    sectionType = "chorus";
                    label = $"Chorus {chorusNum}";
                    chorusNum++;
                }
                else
                {
                    sectionType = "verse";
                    label = $"Verse {verseNum}";
                    verseNum++;
                }
            }
            
            sections.Add(new Section
            {
                StartTime = Math.Round(sectionStart, 2),
                EndTime = Math.Round(sectionEnd, 2),
                SectionType = sectionType,
                SimilarityScore = Math.Round(avgSimilarity, 3),
                IsRepeating = group.Count >= 2,
                Label = label
            });
        }
        
        // Fill gaps with unknown sections
        var allSectionTimes = sections.SelectMany(s => new[] { s.StartTime, s.EndTime })
            .OrderBy(t => t)
            .Distinct()
            .ToList();
        
        if (allSectionTimes.Count == 0 || allSectionTimes[0] > 0.5)
        {
            sections.Insert(0, new Section
            {
                StartTime = 0,
                EndTime = allSectionTimes.Count > 0 ? allSectionTimes[0] : Math.Min(5.0, duration),
                SectionType = "intro",
                Label = "Intro",
                IsRepeating = false,
                SimilarityScore = 0
            });
        }
        
        if (allSectionTimes.Count > 0 && allSectionTimes.Last() < duration - 0.5)
        {
            sections.Add(new Section
            {
                StartTime = allSectionTimes.Last(),
                EndTime = duration,
                SectionType = "outro",
                Label = "Outro",
                IsRepeating = false,
                SimilarityScore = 0
            });
        }
        
        // Sort sections by start time
        sections = sections.OrderBy(s => s.StartTime).ToList();
        
        return sections;
    }
    
    private double[]? ExtractWindowFeatures(List<TimelinePoint> timeline, double startTime, double endTime)
    {
        var points = timeline.Where(p => p.Time >= startTime && p.Time <= endTime).ToList();
        if (points.Count < 2)
            return null;
        
        // Create feature vector: [avgBass, avgMid, avgHigh, avgVolume, bassVariance, midVariance, highVariance]
        var avgBass = points.Average(p => p.Bass);
        var avgMid = points.Average(p => p.Mid);
        var avgHigh = points.Average(p => p.High);
        var avgVolume = points.Average(p => p.Volume);
        
        var bassVariance = points.Count > 1 
            ? points.Sum(p => Math.Pow(p.Bass - avgBass, 2)) / points.Count 
            : 0;
        var midVariance = points.Count > 1 
            ? points.Sum(p => Math.Pow(p.Mid - avgMid, 2)) / points.Count 
            : 0;
        var highVariance = points.Count > 1 
            ? points.Sum(p => Math.Pow(p.High - avgHigh, 2)) / points.Count 
            : 0;
        
        return new double[]
        {
            avgBass / 100.0,      // Normalize to 0-1
            avgMid / 100.0,
            avgHigh / 100.0,
            avgVolume / 100.0,
            Math.Sqrt(bassVariance) / 100.0,
            Math.Sqrt(midVariance) / 100.0,
            Math.Sqrt(highVariance) / 100.0
        };
    }
    
    private double CalculateSimilarity(double[] features1, double[] features2)
    {
        if (features1.Length != features2.Length)
            return 0;
        
        // Cosine similarity
        double dotProduct = 0;
        double magnitude1 = 0;
        double magnitude2 = 0;
        
        for (int i = 0; i < features1.Length; i++)
        {
            dotProduct += features1[i] * features2[i];
            magnitude1 += features1[i] * features1[i];
            magnitude2 += features2[i] * features2[i];
        }
        
        if (magnitude1 == 0 || magnitude2 == 0)
            return 0;
        
        return dotProduct / (Math.Sqrt(magnitude1) * Math.Sqrt(magnitude2));
    }
}


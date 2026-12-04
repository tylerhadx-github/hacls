import axios from 'axios';
import type { AudioAnalysisResult } from '../types/models';

const API_BASE_URL = import.meta.env.PROD ? '/api' : 'http://localhost:5000/api';

export const audioService = {
  async analyzeAudio(file: File): Promise<AudioAnalysisResult> {
    const formData = new FormData();
    formData.append('file', file);

    const response = await axios.post<AudioAnalysisResult>(
      `${API_BASE_URL}/audio/analyze`,
      formData,
      {
        headers: {
          'Content-Type': 'multipart/form-data'
        },
        onUploadProgress: (progressEvent) => {
          if (progressEvent.total) {
            const percentCompleted = Math.round(
              (progressEvent.loaded * 100) / progressEvent.total
            );
            console.log('Upload progress:', percentCompleted);
          }
        }
      }
    );

    return response.data;
  },

  async healthCheck(): Promise<boolean> {
    try {
      await axios.get(`${API_BASE_URL}/audio/health`);
      return true;
    } catch {
      return false;
    }
  }
};


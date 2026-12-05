import axios from 'axios';
import type { AudioAnalysisResult } from '../types/models';
import { SESSION_MODE, analyzeSessionAudio, fetchSessionHealth } from './haSessionApi';

const API_BASE_URL = import.meta.env.PROD ? '/api' : 'http://localhost:5000/api';

export const audioService = {
  async analyzeAudio(file: File): Promise<AudioAnalysisResult> {
    if (SESSION_MODE) {
      return analyzeSessionAudio(file);
    }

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
    if (SESSION_MODE) {
      try {
        await fetchSessionHealth();
        return true;
      } catch {
        return false;
      }
    }
    try {
      await axios.get(`${API_BASE_URL}/audio/health`);
      return true;
    } catch {
      return false;
    }
  }
};

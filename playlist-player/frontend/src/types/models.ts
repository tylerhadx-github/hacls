export interface NowPlayingState {
  payload?: string;
  songFilename?: string;
  songTitle: string;
  lastUpdate: string;
  startTime: string;
  currentPosition: number;
  isPlaying: boolean;
  serverTimeUtc?: string;
  effectiveStartTimeUtc?: string;
  duration?: number;
  lightStartupOffsetSeconds?: number;
}

export interface SongMapping {
  payload: string;
  filename: string;
  title: string;
  duration?: number;
}

// --- 3D house preview (copied from the designer's types/models.ts) ---

export enum LightType {
  LifxBulb = 'lifx_bulb',
  GoveeStrip = 'govee_strip',
  GoveeStripWhite = 'govee_strip_white',
  GoveeBulb = 'govee_bulb',
  GeenioSocket = 'geenio_socket'
}

export type FixtureMeshType = 'sconce' | 'lamp_post' | 'strip' | 'bush' | 'tree' | 'window' | 'flood' | 'deer' | 'snowman';

/** The subset of the designer's Light that the house preview reads (view only). */
export interface Light {
  id: string;
  name: string;
  entityId: string;
  type: LightType;
  position: { x: number; y: number };
  hasSegments?: boolean;
  segmentCount?: number;
  position3d?: { x: number; y: number; z: number }; // metres, house-local frame
  stripPoints3d?: { x: number; y: number; z: number }[]; // polyline for strips
  fixtureMeshType?: FixtureMeshType;
  anchorId?: string; // id of a named anchor in the 3D scene
  /** Other 3D items that share this light's on/off state (e.g. two trees on one plug). Preview only. */
  alsoAnchorIds?: string[];
}

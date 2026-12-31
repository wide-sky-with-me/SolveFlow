import type { Photo } from './platform.types';

export type ImportPhoto = { id: number; photo: Photo; fileName: string; sourceBytes?: number; timestamp?: number; timeSource?: 'modified' | 'filename' };
export { fileNameTime, orderPhotos, movePhoto, type PhotoOrder } from '@solveflow/contracts/local';

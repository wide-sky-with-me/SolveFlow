import { BatchCaptureBuffer as CaptureBuffer } from '@solveflow/image-input/capture-buffer';
import type { Photo } from './platform.types';

export { CAPTURE_BUFFER_LIMIT } from '@solveflow/image-input/capture-buffer';
export class BatchCaptureBuffer extends CaptureBuffer<Photo> {}

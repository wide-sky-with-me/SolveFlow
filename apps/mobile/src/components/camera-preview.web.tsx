import { cameraFrame, encodeFrame, openCamera } from '@solveflow/image-input';
import { useEffect, useImperativeHandle, useRef } from 'react';
import type { CameraPreviewProps } from './camera-preview.types';

// A browser media stream cannot be aborted while the permission prompt is open.
// Always stop a late stream after closing, changing lens, or entering background.
export function CameraPreview({ ref, facing, onReady, onError }: CameraPreviewProps) {
  const video = useRef<HTMLVideoElement>(null);
  const callbacks = useRef({ onReady, onError }); callbacks.current = { onReady, onError };
  useEffect(() => {
    let disposed = false; let stream: MediaStream | undefined;
    const element = video.current;
    async function start() {
      try {
        if (!navigator.mediaDevices?.getUserMedia) throw new Error('CAMERA_UNAVAILABLE');
        const next = await openCamera(facing === 'back');
        if (disposed) { next.getTracks().forEach(track => track.stop()); return; }
        stream = next;
        if (element) { element.srcObject = next; await element.play(); }
      } catch { stream?.getTracks().forEach(track => track.stop()); if (!disposed) callbacks.current.onError(); }
    }
    void start();
    return () => { disposed = true; stream?.getTracks().forEach(track => track.stop()); if (element) element.srcObject = null; };
  }, [facing]);
  useImperativeHandle(ref, () => ({ async takePictureAsync() {
    const canvas = cameraFrame(video.current);
    try {
      const blob = await encodeFrame(canvas);
      return { uri: URL.createObjectURL(blob), width: canvas.width, height: canvas.height, blob, owned: true };
    } finally { canvas.width = 0; canvas.height = 0; }
  } }), []);
  return <video ref={video} autoPlay muted playsInline aria-label="相机预览" onCanPlay={() => callbacks.current.onReady()} onError={() => callbacks.current.onError()} style={{ position: 'absolute', inset: 0, width: '100%', height: '100%', objectFit: 'contain', background: '#172338' }} />;
}

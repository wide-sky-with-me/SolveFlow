/** Ask for detail without excluding devices with lower native resolutions. */
export function openCamera(back: boolean) {
  return navigator.mediaDevices.getUserMedia({ audio: false, video: {
    facingMode: { ideal: back ? 'environment' : 'user' },
    width: { ideal: 3840 }, height: { ideal: 2160 },
  } });
}

export function cameraFrame(element: HTMLVideoElement | null) {
  if (!element || element.readyState < 2 || element.videoWidth < 1 || element.videoHeight < 1) throw new Error('CAMERA_NOT_READY');
  const scale = Math.min(1, 2048 / Math.max(element.videoWidth, element.videoHeight));
  const canvas = document.createElement('canvas');
  canvas.width = Math.max(1, Math.round(element.videoWidth * scale));
  canvas.height = Math.max(1, Math.round(element.videoHeight * scale));
  const context = canvas.getContext('2d');
  if (!context) throw new Error('CAMERA_CAPTURE_FAILED');
  context.drawImage(element, 0, 0, canvas.width, canvas.height);
  return canvas;
}

export function encodeFrame(canvas: HTMLCanvasElement) {
  return new Promise<Blob>((resolve, reject) => canvas.toBlob(value => value ? resolve(value) : reject(new Error('CAMERA_CAPTURE_FAILED')), 'image/jpeg', .95));
}

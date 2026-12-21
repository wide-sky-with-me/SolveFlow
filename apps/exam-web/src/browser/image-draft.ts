// Decision: .agents/notes/implemented/architecture/2026-12-08-dialog-and-image-upload-consistency.md
import { EXAM_SOURCE_IMAGE_BYTES, EXAM_SOURCE_IMAGE_PIXELS } from '@solveflow/contracts/managed-exam';
import { browserImage } from '@solveflow/image-input';
import { MAX_SOURCE_IMAGE_BYTES } from '@solveflow/image-input/formats';
import { newRequestId } from './request-id.js';

export type PreparedDraftImage = {
    id: string;
    uploadRequestId: string;
    file: File;
    url: string;
    assetId: string | null;
};

/** Normalize a user-picked image for exam-web upload while honoring cancellation. */
export async function prepareExamImageFile(file: File, signal?: AbortSignal): Promise<File> {
    const source = await browserImage(file, {
        maxBytes: MAX_SOURCE_IMAGE_BYTES,
        maxPixels: EXAM_SOURCE_IMAGE_PIXELS,
        ...(signal ? { signal } : {}),
    });
    signal?.throwIfAborted();
    const upload = source === file
        ? file
        : new File([source], file.name.replace(/\.[^.]*$/, '') + '.jpg', { type: 'image/jpeg', lastModified: file.lastModified });
    if (upload.size > EXAM_SOURCE_IMAGE_BYTES) throw new Error('转换后的图片超过 10MiB，请先缩小。');
    return upload;
}

export async function prepareExamDraftImages(
    files: File[],
    options: { signal?: AbortSignal; onProgress?: (current: number, total: number) => void } = {},
): Promise<PreparedDraftImage[]> {
    const prepared: PreparedDraftImage[] = [];
    try {
        for (const [index, file] of files.entries()) {
            options.signal?.throwIfAborted();
            options.onProgress?.(index + 1, files.length);
            const upload = await prepareExamImageFile(file, options.signal);
            options.signal?.throwIfAborted();
            prepared.push({
                id: newRequestId(),
                uploadRequestId: newRequestId(),
                file: upload,
                url: URL.createObjectURL(upload),
                assetId: null,
            });
        }
        return prepared;
    } catch (error) {
        for (const item of prepared) URL.revokeObjectURL(item.url);
        throw error;
    }
}

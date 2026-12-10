import { useGT } from "gt-react";
import { useEffect, useEffectEvent, useRef, useState, type RefObject } from "react";

import {
  composerImageAwaitsMarks,
  type ComposerImageAttachment,
  type ComposerThreadTarget,
  type useComposerDraftStore,
} from "../../composerDraftStore";
import { releaseAttachmentUpload } from "../../lib/attachmentUploadQueue";
import {
  markedImageFile,
  fromAnnotationMarks,
  toAnnotationMark,
  type ImageMark,
} from "../../lib/imageAnnotation";
import { toastManager } from "../ui/toast";

/** Opens the annotator on the clean original with the image's marks editable. */
function imageAnnotatorSession(image: ComposerImageAttachment) {
  return {
    image,
    original: image.annotation?.original ?? image.file,
    marks: fromAnnotationMarks(image.annotation?.marks ?? []),
  };
}

export function useComposerImageAnnotation({
  composerImages,
  composerImagesRef,
  annotateComposerDraftImage,
  attachmentDraftTarget,
}: {
  composerImages: readonly ComposerImageAttachment[];
  composerImagesRef: RefObject<ComposerImageAttachment[]>;
  annotateComposerDraftImage: ReturnType<typeof useComposerDraftStore.getState>["annotateImage"];
  attachmentDraftTarget: ComposerThreadTarget;
}) {
  const gt = useGT();
  const [annotating, setAnnotating] = useState<ReturnType<typeof imageAnnotatorSession> | null>(
    null,
  );

  // Keep the translation snapshot of the redraw without restarting it on locale changes.
  const getRestoreErrorReporter = useEffectEvent(() => (image: ComposerImageAttachment) => {
    toastManager.add({
      type: "error",
      title: gt`Could not restore the notes on ${{ name: image.name }}.`,
    });
  });
  // A restored draft keeps an annotated image's original and marks; draw the marks back in.
  const redrawingImageIdsRef = useRef(new Set<string>());
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- redraws restored annotation marks onto image files and publishes the prepared attachments
  useEffect(() => {
    const reportRestoreError = getRestoreErrorReporter();
    for (const image of composerImages) {
      const annotation = image.annotation;
      if (!annotation || !composerImageAwaitsMarks(image)) continue;
      if (redrawingImageIdsRef.current.has(image.id)) continue;
      redrawingImageIdsRef.current.add(image.id);
      void markedImageFile(annotation.original, annotation.marks)
        .then(
          ({ file, size }) =>
            annotateComposerDraftImage(attachmentDraftTarget, image.id, file, {
              ...annotation,
              size,
            }),
          () => {
            reportRestoreError(image);
            annotateComposerDraftImage(attachmentDraftTarget, image.id, annotation.original, null);
          },
        )
        .finally(() => redrawingImageIdsRef.current.delete(image.id));
    }
  }, [annotateComposerDraftImage, attachmentDraftTarget, composerImages]);

  const openImageAnnotation = (image: ComposerImageAttachment) =>
    setAnnotating(imageAnnotatorSession(image));
  const closeImageAnnotation = () => setAnnotating(null);

  /** Bakes the marks into the image; the draft store keeps the notes chip in step. */
  const applyImageAnnotation = async (image: ComposerImageAttachment, marks: ImageMark[]) => {
    const original = image.annotation?.original ?? image.file;
    let marked: Awaited<ReturnType<typeof markedImageFile>> | null = null;
    if (marks.length > 0) {
      try {
        marked = await markedImageFile(original, marks);
      } catch {
        toastManager.add({
          type: "error",
          title: gt`Could not annotate ${{ name: image.name }}.`,
        });
        return;
      }
    }
    setAnnotating(null);
    if (!image.annotation && marks.length === 0) return;
    // The image may have been removed from the draft while the annotator was open.
    if (!composerImagesRef.current.some((candidate) => candidate.id === image.id)) return;
    releaseAttachmentUpload(image.id);
    annotateComposerDraftImage(
      attachmentDraftTarget,
      image.id,
      marked?.file ?? original,
      marked ? { marks: marks.map(toAnnotationMark), original, size: marked.size } : null,
    );
  };

  return { annotating, openImageAnnotation, closeImageAnnotation, applyImageAnnotation };
}

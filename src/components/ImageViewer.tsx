import { useEffect } from 'react';
import { createPortal } from 'react-dom';
import { AnimatePresence, motion } from 'motion/react';
import { springPop } from '../ui/motion';

interface ImageViewerProps {
  url: string | null;
  onClose: () => void;
}

export function ImageViewer({ url, onClose }: ImageViewerProps) {
  useEffect(() => {
    if (!url) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') onClose();
    };
    const previousOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    window.addEventListener('keydown', onKeyDown);
    return () => {
      document.body.style.overflow = previousOverflow;
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [url, onClose]);

  return createPortal(
    <AnimatePresence>
      {url && (
        <motion.div
          key="image-viewer"
          initial={{ opacity: 0 }}
          animate={{ opacity: 1 }}
          exit={{ opacity: 0 }}
          transition={springPop}
          className="fixed inset-0 z-[100] flex items-center justify-center bg-black/80 p-6"
          onClick={onClose}
          role="dialog"
          aria-modal="true"
          aria-label="图片预览"
        >
          <motion.img
            src={url}
            alt="图片预览"
            initial={{ opacity: 0, scale: 0.92 }}
            animate={{ opacity: 1, scale: 1 }}
            exit={{ opacity: 0, scale: 0.92 }}
            transition={springPop}
            onClick={(event) => event.stopPropagation()}
            className="max-h-full max-w-full rounded-xl object-contain shadow-2xl"
          />
          <button
            type="button"
            autoFocus
            onClick={onClose}
            aria-label="关闭图片预览"
            className="absolute top-4 right-4 flex size-9 cursor-pointer items-center justify-center rounded-full bg-white/15 text-xl text-white backdrop-blur hover:bg-white/25 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus"
          >
            ×
          </button>
        </motion.div>
      )}
    </AnimatePresence>,
    document.body,
  );
}

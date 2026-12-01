import React, { useEffect, useRef } from 'react';
import { createPortal } from 'react-dom';
import useFeatureController from './useFeatureController.js';
import BilibiliPanel from './BilibiliPanel.jsx';
import VoicePanel from './VoicePanel.jsx';
import MobilePanel from './MobilePanel.jsx';
import DownloadQueue from './DownloadQueue.jsx';
import MagnetPanel, { MagnetQueue } from './MagnetPanel.jsx';

export default function FeaturePanels({
  panel,
  onClose,
  invoke,
  connected,
  refresh,
  announce,
  onVoiceBadge,
  queueTarget,
}) {
  const magnetQueueHeading = useRef(null);
  const controller = useFeatureController({
    invoke,
    connected,
    refresh,
    announce,
    onVoiceBadge,
  });
  useEffect(() => {
    if (panel) controller.poll();
  }, [panel, controller.poll]);
  return (
    <>
      <BilibiliPanel open={panel === 'bilibili'} onClose={onClose} controller={controller} />
      <VoicePanel open={panel === 'voice'} onClose={onClose} controller={controller} />
      <MobilePanel open={panel === 'mobile'} onClose={onClose} controller={controller} />
      <MagnetPanel
        open={panel === 'magnet'}
        onClose={onClose}
        controller={controller}
        onViewQueue={
          queueTarget
            ? () => {
                onClose();
                requestAnimationFrame(() => magnetQueueHeading.current?.focus());
              }
            : undefined
        }
      />
      {queueTarget &&
        createPortal(
          <>
            <DownloadQueue controller={controller} />
            <MagnetQueue controller={controller} headingRef={magnetQueueHeading} />
          </>,
          queueTarget,
        )}
    </>
  );
}

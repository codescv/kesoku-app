import { create } from 'zustand';
import type { ReactNode } from 'react';
import type { GlossaryEntry } from '../cards/types';

export interface ImageOverlayMeta {
  ref?: string;
  sessionId?: string;
  name?: string;
}

export interface ImageOverlayState extends ImageOverlayMeta {
  url: string;
  bbox?: number[];
}

export interface ImageInfoTarget {
  ref: string;
  sessionId?: string;
  imageUrl?: string;
  name?: string;
}

interface OverlayState {
  fullscreen: ReactNode | null;
  peek: { entry: GlossaryEntry; glossary?: Record<string, GlossaryEntry> } | null;
  image: ImageOverlayState | null;
  imageInfo: ImageInfoTarget | null;
}

export const useOverlays = create<OverlayState>(() => ({ fullscreen: null, peek: null, image: null, imageInfo: null }));

export const overlays = {
  fullscreen(node: ReactNode | null) {
    useOverlays.setState({ fullscreen: node });
  },
  peek(entry: GlossaryEntry | null, glossary?: Record<string, GlossaryEntry>) {
    useOverlays.setState({ peek: entry ? { entry, glossary } : null });
  },
  image(url: string | null, bbox?: number[], meta?: ImageOverlayMeta) {
    useOverlays.setState({
      image: url
        ? {
            url,
            ...(bbox ? { bbox } : {}),
            ...(meta?.ref ? { ref: meta.ref } : {}),
            ...(meta?.sessionId ? { sessionId: meta.sessionId } : {}),
            ...(meta?.name ? { name: meta.name } : {}),
          }
        : null,
    });
  },
  imageInfo(target: ImageInfoTarget | null) {
    useOverlays.setState({ imageInfo: target && target.ref ? target : null });
  },
};

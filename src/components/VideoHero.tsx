import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Volume2, VolumeX } from 'lucide-react';

/*
 * The video-first hero.
 *
 * WHAT CHANGED, AND WHY THE EARLIER ATTEMPT FELT BROKEN
 * -----------------------------------------------------
 * The first pass treated muted playback as a FAILURE MODE — autoplay with
 * sound was the goal, muted was the consolation prize, and the page said so
 * with a "click anywhere for sound" apology. That framing was wrong, and it is
 * why the result felt like something that did not work.
 *
 * For a hero that is advertising the product, muted autoplay is not the
 * fallback. It is the correct design, and it is what every brand film on every
 * landing page does. Browsers block unmuted autoplay precisely because a page
 * that starts talking at you unprompted is hostile — the policy is not an
 * obstacle to this design, it IS this design.
 *
 * So the apology is gone. The loop plays silently behind the headline from the
 * first frame, on every visit, forever. A speaker button offers sound to
 * anyone who wants it. Nothing on screen suggests something failed, because
 * nothing did.
 *
 * THE CONSEQUENCES THAT FOLLOW FROM "IT IS ALWAYS MUTED"
 * -----------------------------------------------------
 *  - **The hero file carries no audio track at all.** It autoplays muted, so
 *    shipping audio means every visitor downloads a stream none of them hear.
 *    The sound-on path loads a second, full file on demand — paid for only by
 *    the people who ask for it.
 *  - **It loops.** A hero that stops is a hero that becomes a still frame
 *    halfway down the funnel.
 *  - **The poster carries the first paint.** The headline must be readable
 *    before a single video byte arrives, so the poster is the background and
 *    the video fades in over it when it can actually play.
 *  - **`preload="none"` below the fold is wrong here and `auto` is wrong too.**
 *    This is above the fold on every visit, so it is `metadata` plus an
 *    explicit play — enough to start, not enough to block the page.
 *
 * ACCESSIBILITY
 * -------------
 * `prefers-reduced-motion` gets the poster, held, with no video fetched at
 * all — not a paused video, no fetch. Someone who has told their OS that
 * motion makes them ill should not pay for the bytes either.
 */

interface Props {
  /** Shown over the film. The page owns its own copy. */
  children: React.ReactNode;
  /**
   * Silent loop. No audio track — see above.
   * Sources are ordered best-codec-first; a browser takes the first it can play.
   */
  loop?: { av1?: string; webm?: string; mp4: string };
  /** The full film, with sound, fetched only if someone asks to hear it. */
  withSound?: string;
  poster?: string;
  /** Darkens the film so overlaid text keeps its contrast. 0–1. */
  scrim?: number;
}

const DEFAULT_LOOP: { av1?: string; webm?: string; mp4: string } = {
  // AV1 covers modern Chromium/Firefox; H.264 covers Safari and everything
  // else. No VP9 rung: at this size AV1 beats it by enough that a third file
  // would cost more in build time than it saves anyone in bytes. Add an
  // AV1-in-WebM rung if a codec-less Chromium build ever matters.
  av1: '/media/hero-loop.av1.mp4',
  mp4: '/media/hero-loop.mp4',
};

export const VideoHero: React.FC<Props> = ({
  children,
  loop = DEFAULT_LOOP,
  withSound = '/media/intro.mp4',
  poster = '/media/hero-poster.jpg',
  scrim = 0.72,
}) => {
  const videoRef = useRef<HTMLVideoElement>(null);
  const [ready, setReady] = useState(false);
  const [sound, setSound] = useState(false);

  const reducedMotion =
    typeof window !== 'undefined' &&
    window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;

  useEffect(() => {
    if (reducedMotion) return;
    const v = videoRef.current;
    if (!v) return;
    // Muted autoplay is permitted everywhere. There is no refusal path to
    // handle, which is the whole point of designing for muted rather than
    // against it.
    void v.play().catch(() => {
      /* a browser with media entirely disabled keeps the poster; fine */
    });
  }, [reducedMotion]);

  /*
   * Sound is a deliberate, gestured act, so it is allowed to swap the source.
   * The silent loop has no audio track to unmute — switching files is the
   * only way, and the click that asked for it is also the activation that
   * lets the new file play.
   */
  const toggleSound = useCallback(() => {
    const v = videoRef.current;
    if (!v) return;

    if (!sound) {
      const at = v.currentTime;
      v.src = withSound;
      v.loop = false;
      v.muted = false;
      v.currentTime = at;
      void v.play().catch(() => setSound(false));
      setSound(true);
    } else {
      v.removeAttribute('src');
      v.load();
      v.loop = true;
      v.muted = true;
      setSound(false);
      void v.play().catch(() => {});
    }
  }, [sound, withSound]);

  return (
    <section
      className="relative isolate w-full overflow-hidden"
      style={{ minHeight: 'min(88vh, 860px)' }}
      aria-label="V12 Apex Atlas"
    >
      {/* The poster is the background, so the headline is legible before any
          video byte lands. The film fades in over it. */}
      <div
        aria-hidden="true"
        className="absolute inset-0 bg-cover bg-center"
        style={{ backgroundImage: `url(${poster})` }}
      />

      {!reducedMotion && (
        <video
          ref={videoRef}
          className="absolute inset-0 h-full w-full object-cover transition-opacity duration-700"
          style={{ opacity: ready ? 1 : 0 }}
          poster={poster}
          muted
          loop
          playsInline
          preload="metadata"
          onCanPlay={() => setReady(true)}
          aria-hidden="true"
          tabIndex={-1}
        >
          {/* Best codec first. AV1 where it decodes, VP9 next, H.264 last —
              the opposite of the old ordering, which offered H.264 first and
              so never served the smaller files to anyone. */}
          {loop.av1 && <source src={loop.av1} type='video/mp4; codecs="av01.0.05M.08"' />}
          {loop.webm && <source src={loop.webm} type='video/webm; codecs="vp9"' />}
          <source src={loop.mp4} type='video/mp4; codecs="avc1.640028"' />
        </video>
      )}

      {/* Scrim. Without it the headline's contrast depends on whatever frame
          happens to be on screen, which is a coin toss. */}
      <div
        aria-hidden="true"
        className="absolute inset-0"
        style={{
          background:
            // Vertical wash for the page edges, plus a radial pool behind the
            // copy. A flat overlay dark enough for the text kills the footage;
            // this keeps the frame bright at the margins where nothing sits.
            `radial-gradient(70% 55% at 50% 52%, rgba(4,5,11,${Math.min(scrim + 0.14, 0.95)}) 0%, rgba(4,5,11,${scrim * 0.5}) 70%, transparent 100%),` +
            `linear-gradient(180deg, rgba(4,5,11,${scrim * 0.8}) 0%, rgba(4,5,11,${scrim * 0.3}) 32%, ` +
            `rgba(4,5,11,${Math.min(scrim + 0.24, 0.97)}) 100%)`,
        }}
      />

      <div className="relative mx-auto flex min-h-[inherit] max-w-5xl flex-col items-center justify-center px-6 py-20 text-center">
        {children}
      </div>

      {!reducedMotion && (
        <button
          type="button"
          onClick={toggleSound}
          aria-label={sound ? 'Mute the film' : 'Play the film with sound'}
          className="absolute bottom-5 right-5 flex items-center gap-2 rounded-full border border-white/25 bg-black/55 px-3.5 py-2 text-xs text-white/85 backdrop-blur-sm transition hover:border-white/60 hover:text-white"
        >
          {sound ? <Volume2 className="h-4 w-4" aria-hidden="true" /> : <VolumeX className="h-4 w-4" aria-hidden="true" />}
          {sound ? 'Mute' : 'Sound'}
        </button>
      )}
    </section>
  );
};

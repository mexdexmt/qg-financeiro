import { ChevronLeft, ChevronRight } from 'lucide-react';
import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type KeyboardEvent,
  type PointerEvent,
} from 'react';
import {
  CARD_DECK_LOCK_DURATION_MS,
  WHEEL_DELTA_THRESHOLD,
  type CreditCardSummary,
} from '../api/types';
import { useI18n } from '../i18n/I18nContext';
import { GraphicalCreditCard } from './GraphicalCreditCard';

export interface CardDeckProps {
  cards: CreditCardSummary[];
  selectedCardId: string | null;
  onSelectCard: (cardId: string) => void;
  compact?: boolean;
}

const SWIPE_THRESHOLD_PX = 40;
const WHEEL_IDLE_RESET_MS = 250;
const LEAVING_GLIDE_MS = 170;

function normalizeWheelDeltaY(event: WheelEvent): number {
  if (event.deltaMode === 1) {
    return event.deltaY * 16;
  }
  if (event.deltaMode === 2) {
    return event.deltaY * 100;
  }
  return event.deltaY;
}

export function CardDeck({
  cards,
  selectedCardId,
  onSelectCard,
  compact = false,
}: CardDeckProps) {
  const { t } = useI18n();
  const deckStageRef = useRef<HTMLDivElement | null>(null);
  const pointerStartXRef = useRef<number | null>(null);

  // Wheel cadence anti-inertia state (stored in refs for 0 re-renders per wheel tick)
  const accumulatedDeltaRef = useRef(0);
  const lastWheelTsRef = useRef(0);
  const lockUntilTsRef = useRef(0);

  // Direction-aware outgoing glide state for organic deck shuffle feel
  const [leavingCard, setLeavingCard] = useState<{
    id: string;
    direction: 'next' | 'prev';
  } | null>(null);
  const leavingTimerRef = useRef<number | null>(null);

  const total = cards.length;
  const activeIdxRaw = cards.findIndex((c) => c.id === selectedCardId);
  const activeIdx = activeIdxRaw >= 0 ? activeIdxRaw : 0;
  const activeCardId = cards[activeIdx]?.id ?? null;

  const triggerShuffleGlide = useCallback(
    (outgoingId: string | null, direction: 'next' | 'prev') => {
      if (!outgoingId) {
        return;
      }
      if (
        typeof window !== 'undefined' &&
        window.matchMedia('(prefers-reduced-motion: reduce)').matches
      ) {
        return;
      }
      if (leavingTimerRef.current !== null) {
        window.clearTimeout(leavingTimerRef.current);
      }
      setLeavingCard({ id: outgoingId, direction });
      leavingTimerRef.current = window.setTimeout(() => {
        setLeavingCard(null);
        leavingTimerRef.current = null;
      }, LEAVING_GLIDE_MS);
    },
    [],
  );

  useEffect(() => {
    return () => {
      if (leavingTimerRef.current !== null) {
        window.clearTimeout(leavingTimerRef.current);
      }
    };
  }, []);

  const goPrev = useCallback(() => {
    if (total <= 1) return;
    const prevIdx = (activeIdx - 1 + total) % total;
    const target = cards[prevIdx];
    if (target) {
      triggerShuffleGlide(activeCardId, 'prev');
      onSelectCard(target.id);
    }
  }, [activeIdx, activeCardId, cards, onSelectCard, total, triggerShuffleGlide]);

  const goNext = useCallback(() => {
    if (total <= 1) return;
    const nextIdx = (activeIdx + 1) % total;
    const target = cards[nextIdx];
    if (target) {
      triggerShuffleGlide(activeCardId, 'next');
      onSelectCard(target.id);
    }
  }, [activeIdx, activeCardId, cards, onSelectCard, total, triggerShuffleGlide]);

  // Keep latest step callbacks in a ref so the non-passive wheel listener stays stable
  const stepCallbacksRef = useRef({ goNext, goPrev });
  stepCallbacksRef.current = { goNext, goPrev };

  // Native non-passive wheel listener (desktop fine pointer only) with delta threshold + 550ms inertia cooldown
  useEffect(() => {
    const stageEl = deckStageRef.current;
    if (!stageEl || total <= 1 || typeof window === 'undefined') {
      return undefined;
    }

    const handleWheel = (event: WheelEvent) => {
      if (!window.matchMedia('(pointer: fine)').matches) {
        return;
      }

      // Strictly lock page scrolling whenever pointer is over the multi-card deck
      event.preventDefault();
      event.stopPropagation();

      const now = performance.now();
      if (now < lockUntilTsRef.current) {
        // Absorb residual trackpad inertia / rapid ticks during cooldown
        accumulatedDeltaRef.current = 0;
        return;
      }

      const deltaY = normalizeWheelDeltaY(event);
      if (deltaY === 0) {
        return;
      }

      if (now - lastWheelTsRef.current > WHEEL_IDLE_RESET_MS) {
        accumulatedDeltaRef.current = 0;
      } else if (
        accumulatedDeltaRef.current !== 0 &&
        Math.sign(deltaY) !== Math.sign(accumulatedDeltaRef.current)
      ) {
        // Direction flip resets accumulator immediately
        accumulatedDeltaRef.current = 0;
      }

      lastWheelTsRef.current = now;
      accumulatedDeltaRef.current += deltaY;

      if (Math.abs(accumulatedDeltaRef.current) >= WHEEL_DELTA_THRESHOLD) {
        const forward = accumulatedDeltaRef.current > 0;
        accumulatedDeltaRef.current = 0;
        lockUntilTsRef.current = now + CARD_DECK_LOCK_DURATION_MS;

        if (forward) {
          stepCallbacksRef.current.goNext();
        } else {
          stepCallbacksRef.current.goPrev();
        }
      }
    };

    stageEl.addEventListener('wheel', handleWheel, { passive: false });
    return () => {
      stageEl.removeEventListener('wheel', handleWheel);
    };
  }, [total]);

  if (total === 0) {
    return null;
  }

  const handleKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.key === 'ArrowLeft') {
      e.preventDefault();
      goPrev();
    } else if (e.key === 'ArrowRight') {
      e.preventDefault();
      goNext();
    }
  };

  const handlePointerDown = (e: PointerEvent<HTMLDivElement>) => {
    pointerStartXRef.current = e.clientX;
  };

  const handlePointerUp = (e: PointerEvent<HTMLDivElement>) => {
    if (pointerStartXRef.current === null) {
      return;
    }
    const delta = e.clientX - pointerStartXRef.current;
    pointerStartXRef.current = null;
    if (delta <= -SWIPE_THRESHOLD_PX) {
      goNext();
    } else if (delta >= SWIPE_THRESHOLD_PX) {
      goPrev();
    }
  };

  // Compute cyclic distance ahead of the active card (0 = front, 1 = behind, 2 = deep behind)
  const visibleLayers = cards.map((card, idx) => {
    const offset = (idx - activeIdx + total) % total;
    return { card, idx, offset };
  });

  // Render deepest stack cards first so front card sits naturally on top
  const orderedLayers = [...visibleLayers].sort((a, b) => b.offset - a.offset);

  return (
    <div className="space-y-3">
      {/* Stacked Deck Stage */}
      <div
        ref={deckStageRef}
        role="region"
        aria-roledescription="carousel"
        aria-label={t.cardsPhase3b.deckRegionAria}
        tabIndex={0}
        onKeyDown={handleKeyDown}
        onPointerDown={handlePointerDown}
        onPointerUp={handlePointerUp}
        className={`relative mx-auto w-full touch-pan-y outline-none focus-visible:ring-2 focus-visible:ring-[#FF5500]/40 focus-visible:rounded-2xl ${
          compact ? 'max-w-[340px] pb-6' : 'max-w-[400px] pb-8'
        }`}
      >
        {/* Sizing spacer matches card aspect ratio */}
        <div className="aspect-[1.586/1] w-full" aria-hidden="true" />

        {orderedLayers.map(({ card, offset }) => {
          const isFront = offset === 0;
          const isVisibleLayer = offset <= 2;
          const isLeaving = leavingCard?.id === card.id && !isFront;

          // GPU-accelerated depth offset, scale & subtle shuffle rotation
          let translateX = isFront
            ? 0
            : offset === 1
              ? compact
                ? 10
                : 14
              : offset === 2
                ? compact
                  ? 18
                  : 26
                : 28;
          let translateY = isFront
            ? 0
            : offset === 1
              ? compact
                ? 10
                : 14
              : offset === 2
                ? compact
                  ? 20
                  : 26
                : 30;
          let scale = isFront ? 1 : offset === 1 ? 0.945 : offset === 2 ? 0.89 : 0.85;
          let rotateDeg = isFront ? 0 : offset === 1 ? 2.4 : offset === 2 ? 4.6 : 5;
          let opacity = isFront ? 1 : offset === 1 ? 0.86 : offset === 2 ? 0.62 : 0;
          let zIndex = total - offset;

          if (isLeaving && leavingCard) {
            if (leavingCard.direction === 'next') {
              // Outgoing card smoothly glides up-left & tucks behind the deck
              translateX = compact ? -22 : -30;
              translateY = compact ? -8 : -12;
              scale = 0.94;
              rotateDeg = -3.4;
              opacity = 0.72;
              zIndex = 0;
            } else {
              // Reverse step glide subtly outward before settling
              translateX = compact ? 24 : 32;
              translateY = compact ? 14 : 18;
              scale = 0.92;
              rotateDeg = 4.2;
              opacity = 0.75;
              zIndex = 0;
            }
          }

          return (
            <div
              key={card.id}
              onClick={() => {
                if (!isFront && isVisibleLayer) {
                  triggerShuffleGlide(activeCardId, 'next');
                  onSelectCard(card.id);
                }
              }}
              style={{
                transform: `translate3d(${translateX}px, ${translateY}px, 0) scale(${scale}) rotate(${rotateDeg}deg)`,
                opacity,
                zIndex,
                pointerEvents: isVisibleLayer ? 'auto' : 'none',
              }}
              className={`${
                isLeaving ? 'qg-card-deck-item-leaving' : 'qg-card-deck-item'
              } absolute inset-x-0 top-0 ${
                !isFront && isVisibleLayer ? 'cursor-pointer' : ''
              }`}
            >
              <GraphicalCreditCard card={card} compact={compact} />
            </div>
          );
        })}
      </div>

      {/* Shuffle Controls, Dots & Subtle Desktop Scroll Cue */}
      {total > 1 ? (
        <div className="space-y-1.5">
          <div className="flex items-center justify-between gap-2">
            <button
              type="button"
              onClick={goPrev}
              aria-label={t.cardsPhase3b.prevCardAria}
              className="flex h-8 w-8 items-center justify-center rounded-full border border-[#E2E8F0] bg-white text-[#475569] transition-colors hover:border-[#FF5500] hover:bg-[#FFF0E6] hover:text-[#D9480F]"
            >
              <ChevronLeft className="h-4 w-4" />
            </button>

            <div className="flex flex-col items-center gap-1">
              <div className="flex items-center gap-1.5">
                {cards.map((c, idx) => {
                  const active = idx === activeIdx;
                  return (
                    <button
                      key={c.id}
                      type="button"
                      onClick={() => {
                        if (c.id !== activeCardId) {
                          triggerShuffleGlide(activeCardId, idx > activeIdx ? 'next' : 'prev');
                          onSelectCard(c.id);
                        }
                      }}
                      aria-label={c.name}
                      aria-current={active ? 'true' : undefined}
                      className={`h-1.5 rounded-full transition-all ${
                        active
                          ? 'w-5 bg-[#FF5500]'
                          : 'w-1.5 bg-[#CBD5E1] hover:bg-[#94A3B8]'
                      }`}
                    />
                  );
                })}
              </div>
              <span className="font-num text-[11px] font-medium text-[#64748B]">
                {t.cardsPhase3b.cardOfTotal(activeIdx + 1, total)}
              </span>
            </div>

            <button
              type="button"
              onClick={goNext}
              aria-label={t.cardsPhase3b.nextCardAria}
              className="flex h-8 w-8 items-center justify-center rounded-full border border-[#E2E8F0] bg-white text-[#475569] transition-colors hover:border-[#FF5500] hover:bg-[#FFF0E6] hover:text-[#D9480F]"
            >
              <ChevronRight className="h-4 w-4" />
            </button>
          </div>

          <p className="hidden text-center text-[10px] text-[#94A3B8] lg:block">
            {t.deckPhase3c.wheelHintDesktop}
          </p>
        </div>
      ) : null}
    </div>
  );
}

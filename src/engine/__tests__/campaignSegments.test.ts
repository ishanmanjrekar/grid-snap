import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createJSONStorage, type StateStorage } from 'zustand/middleware';
import economyData from '../../config/economy.json';
import levelsData from '../../config/levels.json';
import {
  createInitialCampaignSegments,
  flipLevelConfig,
  getDeterministicFlipMode,
  getLevelConfig,
} from '../grid';
import type {
  BlockColor,
  CellBlock,
  ColorSlotIndex,
  EconomyConfig,
  LevelConfig,
  LevelsConfigFile,
} from '../types';
import { parseLevelsPayload } from '../../utils/remoteData';

vi.mock('../../utils/remoteData', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../utils/remoteData')>();
  return {
    ...actual,
    fetchLiveGameConfigs: vi.fn(actual.fetchLiveGameConfigs),
  };
});

import { fetchLiveGameConfigs } from '../../utils/remoteData';
import { useGameStore } from '../../store/gameStore';

const parsedBundled = parseLevelsPayload(
  levelsData as unknown as LevelConfig[] | LevelsConfigFile
);
const bundledLevels = parsedBundled.levels;
const bundledLoop = parsedBundled.campaignLoop;
const bundledEconomy = economyData as unknown as EconomyConfig;

function createMemoryStorage(): {
  storage: StateStorage;
  backing: Map<string, string>;
} {
  const backing = new Map<string, string>();
  const storage: StateStorage = {
    getItem: (name) => backing.get(name) ?? null,
    setItem: (name, value) => {
      backing.set(name, value);
    },
    removeItem: (name) => {
      backing.delete(name);
    },
  };
  return { storage, backing };
}

/**
 * Produces a palette-invariant signature of `(frames, grid)` so we can compare
 * a hydrated board in `useGameStore` against an authored or flipped `LevelConfig`
 * regardless of the random session color palette assigned by `hydrateLevelColors`.
 */
function canonicalizeBoard(
  frames: (BlockColor | ColorSlotIndex)[][],
  grid: (CellBlock | ColorSlotIndex)[][]
): {
  frames: (number | null)[][];
  grid: (number | null)[][];
} {
  const tokenToSlot = new Map<string, number>();
  const mapToken = (val: BlockColor | CellBlock | ColorSlotIndex): number | null => {
    if (val === null || val === 'neutral') return null;
    const key = String(val);
    let idx = tokenToSlot.get(key);
    if (idx === undefined) {
      idx = tokenToSlot.size;
      tokenToSlot.set(key, idx);
    }
    return idx;
  };

  return {
    frames: frames.map((row) => row.map(mapToken)),
    grid: grid.map((row) => row.map(mapToken)),
  };
}

/**
 * Builds synthetic asymmetric 1-move levels `#16..#30` with unique time limits (`200 + id`)
 * and strict asymmetry under horizontal, vertical, and 180-degree flips.
 */
function buildNewLevels16To30(): LevelConfig[] {
  const created: LevelConfig[] = [];
  for (let id = 16; id <= 30; id++) {
    created.push({
      id,
      cols: 3,
      rows: 3,
      difficulty: id % 5 === 0 ? 'hard' : 'normal',
      timeLimitSeconds: 200 + id,
      colorCount: 2,
      frames: [
        [0, null, null],
        [null, null, 1],
        [null, null, null],
      ],
      initialGrid: [
        [null, null, 0],
        [null, null, 1],
        [null, null, null],
      ],
      parMoves: 1,
      scrambleSeed: 9000 + id,
    });
  }
  return created;
}

const newLevels16To30 = buildNewLevels16To30();
const extendedLevels30 = [...bundledLevels, ...newLevels16To30];
const extendedLoop = [21, 22, 23, 24, 25, 26, 27, 28, 29, 30];

describe('Campaign Segments Store Integration & Persistence Migration', () => {
  let backing: Map<string, string>;

  beforeEach(() => {
    const mem = createMemoryStorage();
    backing = mem.backing;
    useGameStore.persist.setOptions({
      storage: createJSONStorage(() => mem.storage),
    });

    vi.mocked(fetchLiveGameConfigs).mockReset();
    useGameStore.setState({
      coins: bundledEconomy.startingCoins,
      lives: bundledEconomy.startingLives,
      lastLifeRegenAt: Date.now(),
      unlockedLevel: 1,
      levelStars: {},
      levelBestTime: {},
      levelLeastMoves: {},
      hasSeenTutorial: false,
      campaignSegments: createInitialCampaignSegments(bundledLevels, bundledLoop),
      levels: bundledLevels,
      campaignLoop: bundledLoop,
      economy: bundledEconomy,
      activeScreen: 'menu',
      activeModal: 'none',
      selectedLevelId: 1,
      activeLevelId: 1,
      escrowActive: false,
      isTimerFrozen: false,
      activeHint: null,
      cachedSolution: [],
      tutorialStep: 'completed',
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  async function seedV1SaveAndRehydrate(unlockedLevel: number) {
    const stars: Record<number, 1 | 2 | 3> = {};
    const bestTime: Record<number, number> = {};
    const leastMoves: Record<number, number> = {};
    for (let slot = 1; slot < unlockedLevel; slot++) {
      stars[slot] = 3;
      bestTime[slot] = 15;
      leastMoves[slot] = 3;
    }

    const v1Payload = {
      version: 1,
      state: {
        coins: 1200,
        lives: 5,
        lastLifeRegenAt: Date.now(),
        unlockedLevel,
        levelStars: stars,
        levelBestTime: bestTime,
        levelLeastMoves: leastMoves,
        hasSeenTutorial: true,
        settings: {
          musicEnabled: true,
          sfxEnabled: true,
          colorblindMode: false,
        },
      },
    };

    backing.set('grid-snap-save', JSON.stringify(v1Payload));
    await useGameStore.persist.rehydrate();
  }

  async function syncThirtyLevels() {
    vi.mocked(fetchLiveGameConfigs).mockResolvedValueOnce({
      levels: extendedLevels30,
      campaignLoop: extendedLoop,
      economy: bundledEconomy,
    });
    await useGameStore.getState().syncRemoteConfigs();
  }

  it('migrates a v1 save at unlockedLevel=32 to v2 and splices new levels #16..#30 at slots 33..47 on remote sync', async () => {
    await seedV1SaveAndRehydrate(32);

    const migrated = useGameStore.getState();
    expect(migrated.unlockedLevel).toBe(32);
    expect(migrated.selectedLevelId).toBe(32);
    expect(migrated.coins).toBe(1200);
    expect(migrated.levelBestTime[1]).toBe(15);
    expect(migrated.levelLeastMoves[1]).toBe(3);
    expect(migrated.campaignSegments).toEqual([
      {
        kind: 'authored',
        startSlot: 1,
        ids: bundledLevels.map((l) => l.id),
      },
      {
        kind: 'loop',
        startSlot: 16,
        loopIds: bundledLoop,
      },
    ]);

    const storedAfterMigrate = JSON.parse(backing.get('grid-snap-save') ?? '{}');
    expect(storedAfterMigrate.version).toBe(2);
    expect(storedAfterMigrate.state.campaignSegments).toEqual(
      migrated.campaignSegments
    );

    await syncThirtyLevels();

    const synced = useGameStore.getState();
    expect(synced.campaignSegments).toEqual([
      {
        kind: 'authored',
        startSlot: 1,
        ids: bundledLevels.map((l) => l.id),
      },
      {
        kind: 'loop',
        startSlot: 16,
        endSlot: 32,
        loopIds: bundledLoop,
      },
      {
        kind: 'authored',
        startSlot: 33,
        ids: newLevels16To30.map((l) => l.id),
      },
      {
        kind: 'loop',
        startSlot: 48,
        loopIds: extendedLoop,
      },
    ]);

    // Slot 32 stays the old flipped loop level (offset (32 - 16) % 10 = 6 -> bundledLoop[6] = 12)
    const expectedSlot32 = flipLevelConfig(
      bundledLevels.find((l) => l.id === bundledLoop[(32 - 16) % bundledLoop.length])!,
      getDeterministicFlipMode(32)
    );
    expect(useGameStore.getState().startLevel(32)).toBe(true);
    let active = useGameStore.getState();
    expect(active.timeLimitSeconds).toBe(expectedSlot32.timeLimitSeconds);
    expect(canonicalizeBoard(active.frames, active.grid)).toEqual(
      canonicalizeBoard(expectedSlot32.frames, expectedSlot32.initialGrid)
    );

    // Slots 33..47 load new unflipped authored levels #16..#30
    for (let i = 0; i < newLevels16To30.length; i++) {
      const slot = 33 + i;
      const expectedNew = newLevels16To30[i];
      useGameStore.setState({ lives: 5, escrowActive: false });
      expect(useGameStore.getState().startLevel(slot)).toBe(true);
      active = useGameStore.getState();

      expect(active.activeLevelId).toBe(slot);
      expect(active.timeLimitSeconds).toBe(200 + expectedNew.id);
      const actualBoard = canonicalizeBoard(active.frames, active.grid);
      const expectedUnflipped = canonicalizeBoard(
        expectedNew.frames,
        expectedNew.initialGrid
      );
      expect(actualBoard).toEqual(expectedUnflipped);

      // Confirm it is strictly unflipped (differs from flipped orientation for this slot)
      const flippedVariant = flipLevelConfig(
        expectedNew,
        getDeterministicFlipMode(slot)
      );
      expect(actualBoard).not.toEqual(
        canonicalizeBoard(flippedVariant.frames, flippedVariant.initialGrid)
      );
    }

    // Slot 48 resumes the flipped loop using the new extendedLoop
    useGameStore.setState({ lives: 5, escrowActive: false });
    const expectedSlot48 = flipLevelConfig(
      extendedLevels30.find((l) => l.id === extendedLoop[0])!,
      getDeterministicFlipMode(48)
    );
    expect(useGameStore.getState().startLevel(48)).toBe(true);
    active = useGameStore.getState();
    expect(active.timeLimitSeconds).toBe(expectedSlot48.timeLimitSeconds);
    expect(canonicalizeBoard(active.frames, active.grid)).toEqual(
      canonicalizeBoard(expectedSlot48.frames, expectedSlot48.initialGrid)
    );
  });

  it('migrates a v1 save at unlockedLevel=71 to v2 and splices new levels #16..#30 at slots 72..86, resuming flipped loop at 87', async () => {
    await seedV1SaveAndRehydrate(71);
    expect(useGameStore.getState().unlockedLevel).toBe(71);

    await syncThirtyLevels();

    const synced = useGameStore.getState();
    expect(synced.campaignSegments).toEqual([
      {
        kind: 'authored',
        startSlot: 1,
        ids: bundledLevels.map((l) => l.id),
      },
      {
        kind: 'loop',
        startSlot: 16,
        endSlot: 71,
        loopIds: bundledLoop,
      },
      {
        kind: 'authored',
        startSlot: 72,
        ids: newLevels16To30.map((l) => l.id),
      },
      {
        kind: 'loop',
        startSlot: 87,
        loopIds: extendedLoop,
      },
    ]);

    // Slot 71 stays old flipped level (offset (71 - 16) % 10 = 5 -> bundledLoop[5] = 11)
    const expectedSlot71 = flipLevelConfig(
      bundledLevels.find((l) => l.id === bundledLoop[(71 - 16) % bundledLoop.length])!,
      getDeterministicFlipMode(71)
    );
    expect(useGameStore.getState().startLevel(71)).toBe(true);
    let active = useGameStore.getState();
    expect(active.timeLimitSeconds).toBe(expectedSlot71.timeLimitSeconds);
    expect(canonicalizeBoard(active.frames, active.grid)).toEqual(
      canonicalizeBoard(expectedSlot71.frames, expectedSlot71.initialGrid)
    );

    // Slots 72..86 load new unflipped authored levels #16..#30
    for (let i = 0; i < newLevels16To30.length; i++) {
      const slot = 72 + i;
      const expectedNew = newLevels16To30[i];
      useGameStore.setState({ lives: 5, escrowActive: false });
      expect(useGameStore.getState().startLevel(slot)).toBe(true);
      active = useGameStore.getState();

      expect(active.timeLimitSeconds).toBe(200 + expectedNew.id);
      expect(canonicalizeBoard(active.frames, active.grid)).toEqual(
        canonicalizeBoard(expectedNew.frames, expectedNew.initialGrid)
      );
    }

    // Slot 87 resumes flipped loop (extendedLoop[0] = 21 with flipMode(87))
    useGameStore.setState({ lives: 5, escrowActive: false });
    const expectedSlot87 = flipLevelConfig(
      extendedLevels30.find((l) => l.id === extendedLoop[0])!,
      getDeterministicFlipMode(87)
    );
    expect(useGameStore.getState().startLevel(87)).toBe(true);
    active = useGameStore.getState();
    expect(active.timeLimitSeconds).toBe(expectedSlot87.timeLimitSeconds);
    expect(canonicalizeBoard(active.frames, active.grid)).toEqual(
      canonicalizeBoard(expectedSlot87.frames, expectedSlot87.initialGrid)
    );
  });

  it('awards first-clear coins & stars on newly spliced levels (33 and 72) and preserves original flipped levels when replaying frozen slots 16..31', async () => {
    // Part A: unlockedLevel = 32 player
    await seedV1SaveAndRehydrate(32);
    await syncThirtyLevels();

    // Replay every frozen historical slot 16..31 and verify it still loads the original flipped level
    for (let slot = 16; slot <= 31; slot++) {
      useGameStore.setState({ lives: 5, escrowActive: false });
      const expectedOriginal = getLevelConfig(slot, bundledLevels, bundledLoop);
      expect(useGameStore.getState().startLevel(slot)).toBe(true);
      const active = useGameStore.getState();
      expect(active.timeLimitSeconds).toBe(expectedOriginal.timeLimitSeconds);
      expect(canonicalizeBoard(active.frames, active.grid)).toEqual(
        canonicalizeBoard(expectedOriginal.frames, expectedOriginal.initialGrid)
      );
    }

    // Unlock slot 33 by clearing slot 32, then solve newly spliced slot 33 (unflipped #16)
    useGameStore.setState({ lives: 5, escrowActive: false });
    expect(useGameStore.getState().startLevel(32)).toBe(true);
    useGameStore.getState().devCheatInstantWin();
    expect(useGameStore.getState().unlockedLevel).toBe(33);

    const coinsBeforeSlot33 = useGameStore.getState().coins;
    expect(useGameStore.getState().startLevel(33)).toBe(true);
    useGameStore.getState().performShift({
      axis: 'row',
      index: 0,
      direction: 'right',
      distance: 1,
    });

    let afterSlot33 = useGameStore.getState();
    expect(afterSlot33.activeModal).toBe('level_complete');
    expect(afterSlot33.lastRewardCoins).toBe(bundledEconomy.levelClearReward);
    expect(afterSlot33.coins).toBe(coinsBeforeSlot33 + bundledEconomy.levelClearReward);
    expect(afterSlot33.levelStars[33]).toBe(3);
    expect(afterSlot33.unlockedLevel).toBe(34);

    // Replaying slot 33 awards 0 coins
    expect(useGameStore.getState().startLevel(33)).toBe(true);
    useGameStore.getState().performShift({
      axis: 'row',
      index: 0,
      direction: 'right',
      distance: 1,
    });
    afterSlot33 = useGameStore.getState();
    expect(afterSlot33.lastRewardCoins).toBe(0);
    expect(afterSlot33.coins).toBe(coinsBeforeSlot33 + bundledEconomy.levelClearReward);

    // Part B: unlockedLevel = 71 player -> clear 71, then earn first-clear coins & stars on slot 72
    await seedV1SaveAndRehydrate(71);
    await syncThirtyLevels();

    useGameStore.setState({ lives: 5, escrowActive: false });
    expect(useGameStore.getState().startLevel(71)).toBe(true);
    useGameStore.getState().devCheatInstantWin();
    expect(useGameStore.getState().unlockedLevel).toBe(72);

    const coinsBeforeSlot72 = useGameStore.getState().coins;
    expect(useGameStore.getState().startLevel(72)).toBe(true);
    useGameStore.getState().performShift({
      axis: 'row',
      index: 0,
      direction: 'right',
      distance: 1,
    });

    const afterSlot72 = useGameStore.getState();
    expect(afterSlot72.activeModal).toBe('level_complete');
    expect(afterSlot72.lastRewardCoins).toBe(bundledEconomy.levelClearReward);
    expect(afterSlot72.coins).toBe(coinsBeforeSlot72 + bundledEconomy.levelClearReward);
    expect(afterSlot72.levelStars[72]).toBe(3);
    expect(afterSlot72.unlockedLevel).toBe(73);
  });

  it('resetAllProgress() resets campaignSegments to a clean 1..N + loop(N+1) timeline', async () => {
    await seedV1SaveAndRehydrate(71);
    await syncThirtyLevels();

    // Confirm player has a 4-segment spliced timeline before reset
    expect(useGameStore.getState().campaignSegments).toHaveLength(4);

    useGameStore.getState().resetAllProgress();

    const resetState = useGameStore.getState();
    expect(resetState.unlockedLevel).toBe(1);
    expect(resetState.selectedLevelId).toBe(1);
    expect(resetState.levelStars).toEqual({});
    expect(resetState.levelBestTime).toEqual({});
    expect(resetState.levelLeastMoves).toEqual({});
    expect(resetState.campaignSegments).toEqual([
      {
        kind: 'authored',
        startSlot: 1,
        ids: extendedLevels30.map((l) => l.id),
      },
      {
        kind: 'loop',
        startSlot: 31,
        loopIds: extendedLoop,
      },
    ]);

    // Verify clean timeline resolves slot 16 directly to unflipped #16 and slot 31 to flipped loop #21
    const slot16 = getLevelConfig(
      16,
      resetState.levels,
      resetState.campaignLoop,
      resetState.campaignSegments
    );
    expect(slot16.id).toBe(16);
    expect(slot16.frames).toEqual(newLevels16To30[0].frames);

    const slot31 = getLevelConfig(
      31,
      resetState.levels,
      resetState.campaignLoop,
      resetState.campaignSegments
    );
    const expected31 = flipLevelConfig(
      extendedLevels30.find((l) => l.id === extendedLoop[0])!,
      getDeterministicFlipMode(31)
    );
    expect(slot31).toEqual(expected31);
  });
});

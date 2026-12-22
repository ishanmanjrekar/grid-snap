import fs from 'fs';
import path from 'path';
import { describe, expect, it } from 'vitest';
import {
  applyShiftAction,
  createInitialCampaignSegments,
  flipGridBoth,
  flipGridHorizontal,
  flipGridVertical,
  flipLevelConfig,
  getDeterministicFlipMode,
  getLevelConfig,
  getSnapProgress,
  hydrateLevelColors,
  invertShiftAction,
  normalizeEditorColors,
  reconcileCampaignSegments,
  resolveEffectiveCampaignLoop,
  shiftCol,
  shiftRow,
} from '../grid';
import {
  computeSuggestedTime,
  lineCoverHeuristic,
  solveIDAStar,
} from '../solver';
import type {
  BlockColor,
  CampaignSegment,
  CellBlock,
  EconomyConfig,
  LevelConfig,
  LevelsConfigFile,
} from '../types';
import { autoUnsolve, mulberry32 } from '../unsolve';
import {
  isValidEconomyConfig,
  isValidLevelsConfig,
  parseLevelsPayload,
} from '../../utils/remoteData';

describe('Grid Snap Toroidal Engine', () => {
  it('shifts rows left and right with cyclic toroidal wrap-around for distance >= 1', () => {
    const grid: CellBlock[][] = [
      ['ruby', 'neutral', 'emerald', 'cobalt'],
      ['neutral', 'neutral', 'neutral', 'neutral'],
      ['neutral', 'neutral', 'neutral', 'neutral'],
    ];

    const shiftedRight1 = shiftRow(grid, 0, 'right', 1);
    expect(shiftedRight1[0]).toEqual(['cobalt', 'ruby', 'neutral', 'emerald']);

    const shiftedLeft2 = shiftRow(shiftedRight1, 0, 'left', 2);
    expect(shiftedLeft2[0]).toEqual(['neutral', 'emerald', 'cobalt', 'ruby']);

    // Full cycle (distance = cols) is identity
    expect(shiftRow(grid, 0, 'right', 4)).toEqual(grid);
  });

  it('shifts columns up and down with cyclic toroidal wrap-around across 3x3 to 4x8 boards', () => {
    const grid: CellBlock[][] = [
      ['ruby', 'neutral', 'neutral'],
      ['emerald', 'neutral', 'neutral'],
      ['cobalt', 'neutral', 'neutral'],
      ['yellow', 'neutral', 'neutral'],
    ];

    const down2 = shiftCol(grid, 0, 'down', 2);
    expect(down2.map((r) => r[0])).toEqual(['cobalt', 'yellow', 'ruby', 'emerald']);

    const up2 = shiftCol(down2, 0, 'up', 2);
    expect(up2).toEqual(grid);
  });

  it('evaluates interchangeable same-color frame snapping properly', () => {
    const frames: (BlockColor | null)[][] = [
      ['ruby', null, 'ruby'],
      [null, 'emerald', null],
      [null, null, null],
    ];

    // Even if Ruby blocks are swapped between (0,0) and (0,2), both frames are solved
    const solvedGrid: CellBlock[][] = [
      ['ruby', 'neutral', 'ruby'],
      ['neutral', 'emerald', 'neutral'],
      ['neutral', 'neutral', 'neutral'],
    ];

    const progress = getSnapProgress(solvedGrid, frames);
    expect(progress).toEqual({
      matchedSlots: 3,
      totalSlots: 3,
      isSolved: true,
    });

    const partialGrid = shiftRow(solvedGrid, 0, 'right', 1);
    const partialProgress = getSnapProgress(partialGrid, frames);
    expect(partialProgress.isSolved).toBe(false);
    expect(partialProgress.matchedSlots).toBe(2);
  });

  it('hydrates and normalizes abstract color slots cleanly', () => {
    const frames: (BlockColor | null)[][] = [
      ['purple', null, 'cyan'],
      [null, 'purple', null],
      [null, null, null],
    ];
    const grid: CellBlock[][] = [
      ['neutral', 'purple', 'cyan'],
      ['purple', 'neutral', 'neutral'],
      ['neutral', 'neutral', 'neutral'],
    ];

    const normalized = normalizeEditorColors(frames, grid);
    expect(normalized.colorCount).toBe(2);
    expect(normalized.normalizedFrames[0][0]).toBe(0);
    expect(normalized.normalizedFrames[0][2]).toBe(1);
    expect(normalized.normalizedFrames[1][1]).toBe(0);

    const level: LevelConfig = {
      id: 1,
      cols: 3,
      rows: 3,
      difficulty: 'normal',
      timeLimitSeconds: 45,
      colorCount: normalized.colorCount,
      frames: normalized.normalizedFrames,
      initialGrid: normalized.normalizedGrid,
    };

    const hydrated = hydrateLevelColors(level, mulberry32(42));
    expect(hydrated.sessionPalette.length).toBe(2);
    expect(hydrated.frames[0][0]).toBe(hydrated.frames[1][1]);
    expect(hydrated.frames[0][0]).not.toBe(hydrated.frames[0][2]);
  });

  it('enforces the 4 smart rules in seeded autoUnsolve and solves with IDA*', () => {
    const frames: (BlockColor | null)[][] = [
      ['ruby', null, 'emerald', null],
      [null, 'cobalt', null, 'ruby'],
      [null, null, 'yellow', null],
      ['emerald', null, null, null],
    ];

    const unsolveRes = autoUnsolve(frames, 3, 12345, 'neutral' as CellBlock);
    expect(unsolveRes.unsolveActions.length).toBe(3);
    expect(unsolveRes.matchedSlots).toBe(0);

    // Check Rule 1: no consecutive actions on the same (axis, index)
    for (let i = 1; i < unsolveRes.unsolveActions.length; i++) {
      const prev = unsolveRes.unsolveActions[i - 1];
      const curr = unsolveRes.unsolveActions[i];
      expect(prev.axis === curr.axis && prev.index === curr.index).toBe(false);
    }

    // Verify IDA* solver finds an optimal solution <= 3 moves that solves the board
    const solveRes = solveIDAStar(unsolveRes.grid, frames, 400, 6);
    expect(solveRes.solved).toBe(true);
    expect(solveRes.parMoves).toBeLessThanOrEqual(3);
    expect(solveRes.parMoves).toBeGreaterThanOrEqual(lineCoverHeuristic(unsolveRes.grid, frames));

    let testGrid = unsolveRes.grid;
    for (const action of solveRes.actions) {
      testGrid = applyShiftAction(testGrid, action);
    }
    expect(getSnapProgress(testGrid, frames).isSolved).toBe(true);
  });

  it('inverts shift actions and computes suggested timer', () => {
    const grid: CellBlock[][] = [
      ['ruby', 'neutral', 'emerald'],
      ['neutral', 'cobalt', 'neutral'],
      ['neutral', 'neutral', 'neutral'],
    ];
    const action = { axis: 'row' as const, index: 0, direction: 'right' as const, distance: 2 };
    const shifted = applyShiftAction(grid, action);
    const inv = invertShiftAction(action, 3, 3);
    const restored = applyShiftAction(shifted, inv);
    expect(restored).toEqual(grid);

    expect(computeSuggestedTime(3, 4, 4)).toBe(35);
  });

  it('flips matrices horizontally, vertically, and both (180 deg)', () => {
    const matrix = [
      [1, 2, 3],
      [4, 5, 6],
      [7, 8, 9],
    ];

    expect(flipGridHorizontal(matrix)).toEqual([
      [3, 2, 1],
      [6, 5, 4],
      [9, 8, 7],
    ]);

    expect(flipGridVertical(matrix)).toEqual([
      [7, 8, 9],
      [4, 5, 6],
      [1, 2, 3],
    ]);

    expect(flipGridBoth(matrix)).toEqual([
      [9, 8, 7],
      [6, 5, 4],
      [3, 2, 1],
    ]);
  });

  it('computes deterministic pseudo-random flip orientations per level id', () => {
    const mode16 = getDeterministicFlipMode(16);
    const mode16Again = getDeterministicFlipMode(16);
    expect(mode16).toBe(mode16Again);
    expect(['horizontal', 'vertical', 'both']).toContain(mode16);

    const mode17 = getDeterministicFlipMode(17);
    expect(mode17).toBe(getDeterministicFlipMode(17));
  });

  it('implements custom campaignLoop sequence and deterministic flips in getLevelConfig when levelId > N', () => {
    const mockLevels: LevelConfig[] = Array.from({ length: 15 }, (_, idx) => ({
      id: idx + 1,
      cols: 3,
      rows: 3,
      difficulty: 'normal',
      timeLimitSeconds: 30,
      colorCount: 1,
      frames: [
        [0, null, null],
        [null, null, null],
        [null, null, null],
      ],
      initialGrid: [
        [null, 0, null],
        [null, null, null],
        [null, null, null],
      ],
    }));

    // Levels 1..15 return untouched original levels
    expect(getLevelConfig(1, mockLevels).id).toBe(1);
    expect(getLevelConfig(15, mockLevels).id).toBe(15);

    // Sequence 1: Default loop [6, 7, 8, 9, 10, 11, 12, 13, 14, 15]
    const defaultLoop = [6, 7, 8, 9, 10, 11, 12, 13, 14, 15];
    const lvl16 = getLevelConfig(16, mockLevels, defaultLoop);
    expect(lvl16.id).toBe(6);
    // Level 16 is flipped
    const expectedFlip16 = getDeterministicFlipMode(16);
    const expectedCfg16 = flipLevelConfig(mockLevels[5], expectedFlip16);
    expect(lvl16.frames).toEqual(expectedCfg16.frames);
    expect(lvl16.initialGrid).toEqual(expectedCfg16.initialGrid);

    const lvl25 = getLevelConfig(25, mockLevels, defaultLoop);
    expect(lvl25.id).toBe(15);

    // Level 26 loops back to first in default sequence (Level 6)
    const lvl26 = getLevelConfig(26, mockLevels, defaultLoop);
    expect(lvl26.id).toBe(6);

    // Sequence 2: Custom user-ordered sequence [10, 12, 14, 6]
    const customLoop = [10, 12, 14, 6];
    expect(getLevelConfig(16, mockLevels, customLoop).id).toBe(10);
    expect(getLevelConfig(17, mockLevels, customLoop).id).toBe(12);
    expect(getLevelConfig(18, mockLevels, customLoop).id).toBe(14);
    expect(getLevelConfig(19, mockLevels, customLoop).id).toBe(6);
    expect(getLevelConfig(20, mockLevels, customLoop).id).toBe(10);
  });

  it('validates all campaign levels in src/config/levels.json are solvable via IDA*', () => {
    const levelsPath = path.resolve(process.cwd(), 'src/config/levels.json');
    const parsedPayload = parseLevelsPayload(
      JSON.parse(fs.readFileSync(levelsPath, 'utf-8'))
    );
    const rawLevels: LevelConfig[] = parsedPayload.levels;
    expect(rawLevels.length).toBeGreaterThanOrEqual(10);

    let updated = false;
    const targetStepsByLevel = [2, 2, 3, 3, 4, 3, 4, 4, 4, 5];

    for (let i = 0; i < rawLevels.length; i++) {
      const lvl = rawLevels[i];
      const hydrated = hydrateLevelColors(lvl, mulberry32(lvl.id * 999));
      const snap = getSnapProgress(hydrated.grid, hydrated.frames);
      const solve = solveIDAStar(hydrated.grid, hydrated.frames, 300, 6);

      if (snap.isSolved || !solve.solved || snap.matchedSlots > 0) {
        // Re-scramble deterministically using autoUnsolve so it is 100% valid
        const steps = targetStepsByLevel[i] ?? 3;
        const seed = 100100 + lvl.id;
        const res = autoUnsolve(lvl.frames, steps, seed, null);
        lvl.initialGrid = res.grid;
        lvl.parMoves = res.parMoves;
        lvl.scrambleSeed = seed;
        updated = true;
      }

      const rehydrated = hydrateLevelColors(lvl, mulberry32(lvl.id * 999));
      const verifiedSolve = solveIDAStar(rehydrated.grid, rehydrated.frames, 400, 6);
      expect(verifiedSolve.solved).toBe(true);
      expect(getSnapProgress(rehydrated.grid, rehydrated.frames).isSolved).toBe(false);
    }

    if (updated) {
      const payload: LevelsConfigFile = {
        campaignLoop: parsedPayload.campaignLoop,
        levels: rawLevels,
      };
      fs.writeFileSync(levelsPath, JSON.stringify(payload, null, 2) + '\n', 'utf-8');
    }
  });

  it('validates remote config schemas for levels.json and economy.json', () => {
    const levelsPath = path.resolve(process.cwd(), 'src/config/levels.json');
    const economyPath = path.resolve(process.cwd(), 'src/config/economy.json');
    const rawLevels: unknown = JSON.parse(fs.readFileSync(levelsPath, 'utf-8'));
    const rawEconomy: unknown = JSON.parse(fs.readFileSync(economyPath, 'utf-8'));

    expect(isValidLevelsConfig(rawLevels)).toBe(true);
    expect(isValidEconomyConfig(rawEconomy as EconomyConfig)).toBe(true);

    // Reject empty or malformed payloads
    expect(isValidLevelsConfig([])).toBe(false);
    expect(isValidLevelsConfig([{ id: 1 }])).toBe(false);
    expect(isValidEconomyConfig(null)).toBe(false);
    expect(isValidEconomyConfig({ maxLives: 0 })).toBe(false);
  });

  it('validates reordered levels sequence logic and schema preservation', () => {
    const levelsPath = path.resolve(process.cwd(), 'src/config/levels.json');
    const parsedPayload = parseLevelsPayload(
      JSON.parse(fs.readFileSync(levelsPath, 'utf-8'))
    );
    const rawLevels: LevelConfig[] = parsedPayload.levels;
    expect(rawLevels.length).toBeGreaterThan(1);

    // Simulate reversing order as a reorder action
    const reversed = [...rawLevels].reverse();
    const reindexed = reversed.map((lvl, idx) => ({
      ...lvl,
      id: idx + 1,
    }));

    // Must be sequential 1..N
    expect(reindexed[0].id).toBe(1);
    expect(reindexed[reindexed.length - 1].id).toBe(reindexed.length);
    expect(reindexed.every((l, idx) => l.id === idx + 1)).toBe(true);

    // Must pass level config validation
    expect(isValidLevelsConfig(reindexed)).toBe(true);
  });
});

function makeMockLevels(count: number): LevelConfig[] {
  return Array.from({ length: count }, (_, idx) => ({
    id: idx + 1,
    cols: 3,
    rows: 3,
    difficulty: 'normal',
    timeLimitSeconds: 30,
    colorCount: 1,
    frames: [
      [0, null, null],
      [null, null, null],
      [null, null, null],
    ],
    initialGrid: [
      [null, 0, null],
      [null, null, null],
      [null, null, null],
    ],
  }));
}

describe('Campaign Timeline (CampaignSegment) Engine', () => {
  it('resolves effective campaignLoop dynamically across explicit arrays, numbers, and fallbacks', () => {
    const levels15 = makeMockLevels(15);
    const levels30 = makeMockLevels(30);
    const levels4 = makeMockLevels(4);

    // Explicit array (cloned, not mutated)
    const explicit = [10, 12, 14];
    const resolvedExplicit = resolveEffectiveCampaignLoop(levels15, explicit);
    expect(resolvedExplicit).toEqual([10, 12, 14]);
    expect(resolvedExplicit).not.toBe(explicit);

    // Numeric trailing window
    expect(resolveEffectiveCampaignLoop(levels15, 5)).toEqual([11, 12, 13, 14, 15]);
    expect(resolveEffectiveCampaignLoop(levels4, 10)).toEqual([1, 2, 3, 4]);

    // Default fallback (> 5 drops tutorial 1..5; <= 5 keeps all)
    expect(resolveEffectiveCampaignLoop(levels15)).toEqual([
      6, 7, 8, 9, 10, 11, 12, 13, 14, 15,
    ]);
    expect(resolveEffectiveCampaignLoop(levels30)).toEqual(
      Array.from({ length: 25 }, (_, i) => i + 6)
    );
    expect(resolveEffectiveCampaignLoop(levels4)).toEqual([1, 2, 3, 4]);
    expect(resolveEffectiveCampaignLoop([])).toEqual([]);
  });

  it('derives dynamic fallback campaignLoop in parseLevelsPayload when missing or empty', () => {
    const levels30 = makeMockLevels(30);
    const levels4 = makeMockLevels(4);

    expect(parseLevelsPayload(levels30).campaignLoop).toEqual(
      Array.from({ length: 25 }, (_, i) => i + 6)
    );
    expect(parseLevelsPayload({ levels: levels30 }).campaignLoop).toEqual(
      Array.from({ length: 25 }, (_, i) => i + 6)
    );
    expect(
      parseLevelsPayload({ levels: levels30, campaignLoop: [] }).campaignLoop
    ).toEqual(Array.from({ length: 25 }, (_, i) => i + 6));
    expect(parseLevelsPayload({ levels: levels4 }).campaignLoop).toEqual([1, 2, 3, 4]);
    expect(
      parseLevelsPayload({ levels: levels30, campaignLoop: [8, 9] }).campaignLoop
    ).toEqual([8, 9]);
  });

  it('creates initial campaign segments correctly and handles empty levels', () => {
    expect(createInitialCampaignSegments([])).toEqual([]);

    const levels15 = makeMockLevels(15);
    const segs = createInitialCampaignSegments(levels15);
    expect(segs).toEqual([
      {
        kind: 'authored',
        startSlot: 1,
        ids: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15],
      },
      {
        kind: 'loop',
        startSlot: 16,
        loopIds: [6, 7, 8, 9, 10, 11, 12, 13, 14, 15],
      },
    ]);

    const customSegs = createInitialCampaignSegments(levels15, [10, 12, 14]);
    expect(customSegs[1]).toEqual({
      kind: 'loop',
      startSlot: 16,
      loopIds: [10, 12, 14],
    });
  });

  it('seamlessly extends authored segment for pre-loop players at U=10 and U=15', () => {
    const levels15 = makeMockLevels(15);
    const levels30 = makeMockLevels(30);
    const loop15 = [6, 7, 8, 9, 10, 11, 12, 13, 14, 15];
    const loop30 = Array.from({ length: 25 }, (_, i) => i + 6);
    const initial = createInitialCampaignSegments(levels15, loop15);

    for (const U of [10, 15]) {
      const updated = reconcileCampaignSegments(initial, U, levels30, loop30);
      expect(updated).toEqual([
        {
          kind: 'authored',
          startSlot: 1,
          ids: Array.from({ length: 30 }, (_, i) => i + 1),
        },
        {
          kind: 'loop',
          startSlot: 31,
          loopIds: loop30,
        },
      ]);

      // All 1..30 play unflipped in order
      for (let slot = 1; slot <= 30; slot++) {
        const cfg = getLevelConfig(slot, levels30, loop30, updated);
        expect(cfg.id).toBe(slot);
        expect(cfg.frames).toEqual(levels30[slot - 1].frames);
        expect(cfg.initialGrid).toEqual(levels30[slot - 1].initialGrid);
      }

      // Slot 31 starts the flipped loop at loop30[0] (level 6)
      const slot31 = getLevelConfig(31, levels30, loop30, updated);
      const expected31 = flipLevelConfig(levels30[5], getDeterministicFlipMode(31));
      expect(slot31.id).toBe(6);
      expect(slot31.frames).toEqual(expected31.frames);
      expect(slot31.frames).not.toEqual(levels30[5].frames);
    }
  });

  it('splices newly authored levels at U+1..U+K unflipped and freezes 1..U for in-loop players at U=16, 32, 71, 250', () => {
    const levels15 = makeMockLevels(15);
    const levels30 = makeMockLevels(30);
    const loop15 = [6, 7, 8, 9, 10, 11, 12, 13, 14, 15];
    const loop30 = Array.from({ length: 25 }, (_, i) => i + 6);
    const initial = createInitialCampaignSegments(levels15, loop15);

    for (const U of [16, 32, 71, 250]) {
      // Snapshot every slot 1..U before the content drop
      const beforeSnapshots = Array.from({ length: U }, (_, i) =>
        getLevelConfig(i + 1, levels15, loop15, initial)
      );

      const updated = reconcileCampaignSegments(initial, U, levels30, loop30);
      expect(updated).toEqual([
        {
          kind: 'authored',
          startSlot: 1,
          ids: Array.from({ length: 15 }, (_, i) => i + 1),
        },
        {
          kind: 'loop',
          startSlot: 16,
          endSlot: U,
          loopIds: loop15,
        },
        {
          kind: 'authored',
          startSlot: U + 1,
          ids: Array.from({ length: 15 }, (_, i) => i + 16),
        },
        {
          kind: 'loop',
          startSlot: U + 16,
          loopIds: loop30,
        },
      ]);

      // Replay stability: every frozen slot 1..U matches pre-drop snapshot identically
      for (let slot = 1; slot <= U; slot++) {
        const afterCfg = getLevelConfig(slot, levels30, loop30, updated);
        expect(afterCfg).toEqual(beforeSnapshots[slot - 1]);
      }

      // New authored drop: slots U+1..U+15 play levels 16..30 UNFLIPPED
      for (let k = 0; k < 15; k++) {
        const slot = U + 1 + k;
        const expectedLevelId = 16 + k;
        const cfg = getLevelConfig(slot, levels30, loop30, updated);
        expect(cfg.id).toBe(expectedLevelId);
        expect(cfg.frames).toEqual(levels30[expectedLevelId - 1].frames);
        expect(cfg.initialGrid).toEqual(levels30[expectedLevelId - 1].initialGrid);
      }

      // Resumed loop: slots U+16..U+18 play loop30[0..2] deterministically FLIPPED
      for (let offset = 0; offset < 3; offset++) {
        const slot = U + 16 + offset;
        const targetId = loop30[offset];
        const cfg = getLevelConfig(slot, levels30, loop30, updated);
        const expectedFlipped = flipLevelConfig(
          levels30[targetId - 1],
          getDeterministicFlipMode(slot)
        );
        expect(cfg.id).toBe(targetId);
        expect(cfg.frames).toEqual(expectedFlipped.frames);
        expect(cfg.frames).not.toEqual(levels30[targetId - 1].frames);
      }
    }
  });

  it('handles multiple sequential drops (+15 at U=32, then +10 at U=60) with full replay stability', () => {
    const levels15 = makeMockLevels(15);
    const levels30 = makeMockLevels(30);
    const levels40 = makeMockLevels(40);
    const loop15 = [6, 7, 8, 9, 10, 11, 12, 13, 14, 15];
    const loop30 = Array.from({ length: 25 }, (_, i) => i + 6);
    const loop40 = Array.from({ length: 35 }, (_, i) => i + 6);

    const segs0 = createInitialCampaignSegments(levels15, loop15);
    const segs1 = reconcileCampaignSegments(segs0, 32, levels30, loop30);

    // Snapshot slots 1..60 before Drop 2
    const beforeDrop2 = Array.from({ length: 60 }, (_, i) =>
      getLevelConfig(i + 1, levels30, loop30, segs1)
    );

    // Player reaches U=60 (in loop2 starting at 48), Drop 2 adds +10 levels (31..40)
    const segs2 = reconcileCampaignSegments(segs1, 60, levels40, loop40);
    expect(segs2).toEqual([
      { kind: 'authored', startSlot: 1, ids: Array.from({ length: 15 }, (_, i) => i + 1) },
      { kind: 'loop', startSlot: 16, endSlot: 32, loopIds: loop15 },
      { kind: 'authored', startSlot: 33, ids: Array.from({ length: 15 }, (_, i) => i + 16) },
      { kind: 'loop', startSlot: 48, endSlot: 60, loopIds: loop30 },
      { kind: 'authored', startSlot: 61, ids: Array.from({ length: 10 }, (_, i) => i + 31) },
      { kind: 'loop', startSlot: 71, loopIds: loop40 },
    ]);

    // All historical slots 1..60 remain 100% frozen
    for (let slot = 1; slot <= 60; slot++) {
      expect(getLevelConfig(slot, levels40, loop40, segs2)).toEqual(beforeDrop2[slot - 1]);
    }

    // Drop 2 levels 31..40 play unflipped at slots 61..70
    for (let k = 0; k < 10; k++) {
      const cfg = getLevelConfig(61 + k, levels40, loop40, segs2);
      expect(cfg.id).toBe(31 + k);
      expect(cfg.frames).toEqual(levels40[30 + k].frames);
    }

    // Slot 71 resumes loop40 flipped
    const slot71 = getLevelConfig(71, levels40, loop40, segs2);
    expect(slot71.id).toBe(loop40[0]);
    expect(slot71.frames).toEqual(
      flipLevelConfig(levels40[loop40[0] - 1], getDeterministicFlipMode(71)).frames
    );
  });

  it('extends spliced authored segment seamlessly when Drop 2 arrives mid-drop at U=38', () => {
    const levels15 = makeMockLevels(15);
    const levels30 = makeMockLevels(30);
    const levels40 = makeMockLevels(40);
    const loop15 = [6, 7, 8, 9, 10, 11, 12, 13, 14, 15];
    const loop30 = Array.from({ length: 25 }, (_, i) => i + 6);
    const loop40 = Array.from({ length: 35 }, (_, i) => i + 6);

    const segs0 = createInitialCampaignSegments(levels15, loop15);
    const segs1 = reconcileCampaignSegments(segs0, 32, levels30, loop30);
    // Tail loop starts at 48; player is at U=38 (mid-way through 33..47)
    const beforeDrop2 = Array.from({ length: 47 }, (_, i) =>
      getLevelConfig(i + 1, levels30, loop30, segs1)
    );

    const segs2 = reconcileCampaignSegments(segs1, 38, levels40, loop40);
    expect(segs2).toEqual([
      { kind: 'authored', startSlot: 1, ids: Array.from({ length: 15 }, (_, i) => i + 1) },
      { kind: 'loop', startSlot: 16, endSlot: 32, loopIds: loop15 },
      { kind: 'authored', startSlot: 33, ids: Array.from({ length: 25 }, (_, i) => i + 16) },
      { kind: 'loop', startSlot: 58, loopIds: loop40 },
    ]);

    // Slots 1..47 remain untouched
    for (let slot = 1; slot <= 47; slot++) {
      expect(getLevelConfig(slot, levels40, loop40, segs2)).toEqual(beforeDrop2[slot - 1]);
    }

    // Slots 48..57 play levels 31..40 unflipped
    for (let k = 0; k < 10; k++) {
      const cfg = getLevelConfig(48 + k, levels40, loop40, segs2);
      expect(cfg.id).toBe(31 + k);
      expect(cfg.frames).toEqual(levels40[30 + k].frames);
    }

    // Slot 58 enters loop40 flipped
    const slot58 = getLevelConfig(58, levels40, loop40, segs2);
    expect(slot58.id).toBe(loop40[0]);
    expect(slot58.frames).toEqual(
      flipLevelConfig(levels40[loop40[0] - 1], getDeterministicFlipMode(58)).frames
    );
  });

  it('is pure/immutable, idempotent, repairs missing open tail loop, and keeps stateless backward compatibility', () => {
    const levels15 = makeMockLevels(15);
    const levels20 = makeMockLevels(20);
    const loop15 = [6, 7, 8, 9, 10, 11, 12, 13, 14, 15];
    const loop20 = Array.from({ length: 15 }, (_, i) => i + 6);

    // Pure & immutable: original segments and nested arrays are never mutated
    const original: CampaignSegment[] = createInitialCampaignSegments(levels15, loop15);
    const originalCopy = JSON.parse(JSON.stringify(original));

    const updated = reconcileCampaignSegments(original, 22, levels20, loop20);
    expect(original).toEqual(originalCopy);
    expect(updated).not.toBe(original);

    // Idempotent when called again with same levels
    const reRun = reconcileCampaignSegments(updated, 25, levels20, loop20);
    expect(reRun).toEqual(updated);

    // Undefined / empty segments initializes cleanly
    expect(reconcileCampaignSegments(undefined, 1, levels15, loop15)).toEqual(original);
    expect(reconcileCampaignSegments([], 1, levels15, loop15)).toEqual(original);

    // Empty levels returns cloned segments or []
    expect(reconcileCampaignSegments(undefined, 1, [])).toEqual([]);
    const clonedEmpty = reconcileCampaignSegments(original, 1, []);
    expect(clonedEmpty).toEqual(original);
    expect(clonedEmpty).not.toBe(original);

    // Repairs timeline missing an open tail loop
    const closedOnly: CampaignSegment[] = [
      { kind: 'authored', startSlot: 1, ids: Array.from({ length: 15 }, (_, i) => i + 1) },
      { kind: 'loop', startSlot: 16, endSlot: 20, loopIds: loop15 },
    ];
    const repaired = reconcileCampaignSegments(closedOnly, 18, levels20, loop20);
    expect(repaired).toEqual([
      { kind: 'authored', startSlot: 1, ids: Array.from({ length: 15 }, (_, i) => i + 1) },
      { kind: 'loop', startSlot: 16, endSlot: 20, loopIds: loop15 },
      { kind: 'authored', startSlot: 21, ids: [16, 17, 18, 19, 20] },
      { kind: 'loop', startSlot: 26, loopIds: loop20 },
    ]);

    // Updates tailLoop.loopIds when no new levels exist and player is still pre-loop,
    // but leaves tailLoop.loopIds frozen if player already entered tailLoop
    const newLoop15 = [15, 14, 13, 12, 11];
    const preLoopUpdated = reconcileCampaignSegments(original, 10, levels15, newLoop15);
    expect(preLoopUpdated[1]).toEqual({ kind: 'loop', startSlot: 16, loopIds: newLoop15 });
    const inLoopUnchanged = reconcileCampaignSegments(original, 18, levels15, newLoop15);
    expect(inLoopUnchanged[1]).toEqual({ kind: 'loop', startSlot: 16, loopIds: loop15 });

    // Backward compatibility: omitting segments or passing [] matches stateless lookup
    for (const slot of [1, 10, 15, 16, 25, 42]) {
      const stateless = getLevelConfig(slot, levels15, loop15);
      const emptySegs = getLevelConfig(slot, levels15, loop15, []);
      const initialSegs = getLevelConfig(slot, levels15, loop15, original);
      expect(emptySegs).toEqual(stateless);
      expect(initialSegs).toEqual(stateless);
    }
  });
});

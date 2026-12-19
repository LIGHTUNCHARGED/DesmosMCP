import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import type { GraphExpression, MathExpression } from '../src/domain.js';
import { CalculatorError } from '../web/helpers.js';
import { forDesmos, Playback } from '../web/playback.js';

function numFromLatex(latex: string): number {
  const rhs = latex.slice(latex.indexOf('=') + 1).trim();
  const sci = /^([+-]?(?:\d+\.?\d*|\.\d+))\s*\\(?:cdot|times)\s*10\^\{\s*([+-]?\d+)\s*\}$/.exec(rhs);
  return sci ? Number(`${sci[1]}e${sci[2]}`) : Number(rhs);
}

function assertUnsupported(fn: () => void, label: string): void {
  assert.throws(
    fn,
    (err: unknown) => err instanceof CalculatorError && err.code === 'UNSUPPORTED_CAPABILITY',
    `Expected UNSUPPORTED_CAPABILITY for ${label}`,
  );
}

const makeSlider = (overrides: Partial<MathExpression> = {}): MathExpression => ({
  id: 'a',
  type: 'expression',
  latex: 'a=0',
  sliderBounds: { min: '0', max: '4' },
  ...overrides,
});

function createHarness() {
  const writes: Array<Array<{ id: string; latex: string }>> = [];
  let changes = 0;
  const playback = new Playback(
    (patches) => writes.push(patches),
    () => {
      changes += 1;
    },
  );
  const lastValue = (id = 'a'): number | undefined => {
    for (let i = writes.length - 1; i >= 0; i -= 1) {
      const hit = writes[i].find((p) => p.id === id);
      if (hit) return numFromLatex(hit.latex);
    }
    return undefined;
  };
  return {
    playback,
    writes,
    get changes() {
      return changes;
    },
    lastValue,
  };
}

describe('forDesmos', () => {
  it('strips custom params and forces playing:false without mutating input', () => {
    const input = makeSlider({ playing: true, animationMode: 'LOOP_FORWARD', animationSpeed: 2 });
    const snapshot = structuredClone(input);
    const out = forDesmos(input) as MathExpression;

    assert.deepEqual(input, snapshot);
    assert.equal(out.playing, false);
    assert.equal('animationMode' in out, false);
    assert.equal('animationSpeed' in out, false);
    assert.equal(out.latex, 'a=0');
  });

  it('forces playing:false when only animationMode or only animationSpeed is set', () => {
    const onlyMode = forDesmos(makeSlider({ animationMode: 'PLAY_ONCE' })) as MathExpression;
    assert.equal(onlyMode.playing, false);
    assert.equal('animationMode' in onlyMode, false);

    const onlySpeed = forDesmos(makeSlider({ animationSpeed: 0.5, playing: true })) as MathExpression;
    assert.equal(onlySpeed.playing, false);
    assert.equal('animationSpeed' in onlySpeed, false);
  });

  it('leaves native sliders and non-expression items untouched', () => {
    const native = makeSlider({ playing: true });
    assert.equal(forDesmos(native), native);
    assert.equal((forDesmos(native) as MathExpression).playing, true);

    const text: GraphExpression = { id: 'n1', type: 'text', text: 'note' };
    const table: GraphExpression = {
      id: 't1',
      type: 'table',
      columns: [{ latex: 'x_1', values: ['1'] }],
    };
    const folder: GraphExpression = { id: 'f1', type: 'folder', title: 'grp' };
    assert.equal(forDesmos(text), text);
    assert.equal(forDesmos(table), table);
    assert.equal(forDesmos(folder), folder);
  });
});

describe('Playback modes and timing', () => {
  it('defaults to pingpong (LOOP_FORWARD_REVERSE) with 4s traversal at speed 1', (t) => {
    t.mock.timers.enable({ apis: ['setInterval', 'Date'], now: 1_000 });
    const h = createHarness();
    try {
      h.playback.configure([makeSlider({ animationSpeed: 1, playing: true })]);

      t.mock.timers.tick(2_000);
      assert.equal(h.lastValue(), 2);

      t.mock.timers.tick(2_000);
      assert.equal(h.lastValue(), 4);

      t.mock.timers.tick(2_000);
      assert.equal(h.lastValue(), 2);

      t.mock.timers.tick(2_000);
      assert.equal(h.lastValue(), 0);

      t.mock.timers.tick(1_000);
      assert.equal(h.lastValue(), 1);
      assert.ok(h.changes > 0);
    } finally {
      h.playback.stop();
    }
  });

  it('scales traversal rate by animationSpeed (2x = 2s, 0.5x = 8s)', (t) => {
    t.mock.timers.enable({ apis: ['setInterval', 'Date'], now: 1_000 });
    const fast = createHarness();
    const slow = createHarness();
    try {
      fast.playback.configure([
        makeSlider({
          id: 'f',
          latex: 'a=0',
          animationMode: 'LOOP_FORWARD',
          animationSpeed: 2,
          playing: true,
        }),
      ]);
      slow.playback.configure([
        makeSlider({
          id: 's',
          latex: 'b=0',
          animationMode: 'LOOP_FORWARD',
          animationSpeed: 0.5,
          playing: true,
        }),
      ]);

      t.mock.timers.tick(1_000);
      assert.equal(fast.lastValue('f'), 2);
      assert.equal(slow.lastValue('s'), 0.5);

      t.mock.timers.tick(1_000);
      assert.equal(fast.lastValue('f'), 0); // wrapped after 2s
      assert.equal(slow.lastValue('s'), 1);

      t.mock.timers.tick(2_000);
      assert.equal(slow.lastValue('s'), 2); // halfway at 4s
    } finally {
      fast.playback.stop();
      slow.playback.stop();
    }
  });

  it('handles LOOP_FORWARD wrapping seamlessly across bounds', (t) => {
    t.mock.timers.enable({ apis: ['setInterval', 'Date'], now: 1_000 });
    const h = createHarness();
    try {
      h.playback.configure([makeSlider({ latex: 'a=3', animationMode: 'LOOP_FORWARD', playing: true })]);

      t.mock.timers.tick(1_000);
      assert.equal(h.lastValue(), 0);

      t.mock.timers.tick(2_000);
      assert.equal(h.lastValue(), 2);
    } finally {
      h.playback.stop();
    }
  });

  it('handles PLAY_ONCE, stops at max, notifies changed, and replays from min when restarted', (t) => {
    t.mock.timers.enable({ apis: ['setInterval', 'Date'], now: 1_000 });
    const h = createHarness();
    try {
      h.playback.configure([
        makeSlider({ animationMode: 'PLAY_ONCE', animationSpeed: 2, playing: true }),
      ]);

      t.mock.timers.tick(2_000);
      assert.equal(h.lastValue(), 4);
      const projectedDone = h.playback.project(
        makeSlider({ latex: 'a=4', playing: false }),
      ) as MathExpression;
      assert.equal(projectedDone.playing, false);
      assert.equal(projectedDone.animationMode, 'PLAY_ONCE');
      assert.equal(projectedDone.animationSpeed, 2);

      const writesAtDone = h.writes.length;
      const changesAtDone = h.changes;
      t.mock.timers.tick(2_000);
      assert.equal(h.writes.length, writesAtDone);
      assert.equal(h.changes, changesAtDone);

      // Restarting PLAY_ONCE while at max replays from min.
      h.playback.configure([
        makeSlider({ latex: 'a=4', animationMode: 'PLAY_ONCE', animationSpeed: 2, playing: true }),
      ]);
      t.mock.timers.tick(500);
      assert.equal(h.lastValue(), 1);
      assert.equal(
        (h.playback.project(makeSlider({ latex: 'a=1', playing: false })) as MathExpression).playing,
        true,
      );
    } finally {
      h.playback.stop();
    }
  });

  it('handles PLAY_INDEFINITELY past max without clamping or wrapping', (t) => {
    t.mock.timers.enable({ apis: ['setInterval', 'Date'], now: 1_000 });
    const h = createHarness();
    try {
      h.playback.configure([
        makeSlider({ animationMode: 'PLAY_INDEFINITELY', animationSpeed: 2, playing: true }),
      ]);

      t.mock.timers.tick(4_000);
      assert.equal(h.lastValue(), 8);
      assert.equal(
        (h.playback.project(makeSlider({ latex: 'a=8', playing: false })) as MathExpression).playing,
        true,
      );
    } finally {
      h.playback.stop();
    }
  });

  it('snaps stepped sliders, avoids duplicate writes, cleans float noise, and allows unbounded step', (t) => {
    t.mock.timers.enable({ apis: ['setInterval', 'Date'], now: 1_000 });
    const h = createHarness();
    try {
      h.playback.configure([
        makeSlider({
          id: 's1',
          latex: 'a=0',
          sliderBounds: { min: '0', max: '1', step: '0.1' },
          animationMode: 'PLAY_ONCE',
          animationSpeed: 1,
          playing: true,
        }),
        makeSlider({
          id: 's2',
          latex: 'b=0',
          sliderBounds: { min: '0', max: '4', step: '1' },
          animationMode: 'PLAY_INDEFINITELY',
          animationSpeed: 1,
          playing: true,
        }),
      ]);

      t.mock.timers.tick(1_200);
      const s1Patch = h.writes.flat().find((p) => p.id === 's1' && p.latex === 'a=0.3');
      assert.ok(s1Patch, 'expected clean a=0.3 without float noise');
      assert.equal(h.lastValue('s2'), 1);

      t.mock.timers.tick(4_000);
      assert.equal(h.lastValue('s1'), 1);
      assert.equal(h.lastValue('s2'), 5);

      // Verify no consecutive identical values for the same slider.
      let prevS2 = 0;
      for (const batch of h.writes) {
        const hit = batch.find((p) => p.id === 's2');
        if (hit) {
          const v = numFromLatex(hit.latex);
          assert.notEqual(v, prevS2);
          prevS2 = v;
        }
      }
    } finally {
      h.playback.stop();
    }
  });

  it('defaults omitted sliderBounds to [-10, 10] and supports Greek, subscripts, and scientific notation', (t) => {
    t.mock.timers.enable({ apis: ['setInterval', 'Date'], now: 1_000 });
    const h = createHarness();
    try {
      h.playback.configure([
        { id: 'def', type: 'expression', latex: '\\theta=0', animationSpeed: 1, playing: true },
        {
          id: 'sub',
          type: 'expression',
          latex: 'x_0=1\\cdot 10^{-2}',
          sliderBounds: { min: '0', max: '4\\times 10^{-2}', step: '' },
          animationMode: 'LOOP_FORWARD',
          playing: true,
        },
      ]);

      t.mock.timers.tick(1_000);
      assert.equal(h.lastValue('def'), 5);
      assert.ok(Math.abs((h.lastValue('sub') ?? 0) - 0.02) < 1e-12);
    } finally {
      h.playback.stop();
    }
  });
});

describe('Playback lifecycle and projection', () => {
  it('batches multiple playing sliders per tick and ignores native sliders', (t) => {
    t.mock.timers.enable({ apis: ['setInterval', 'Date'], now: 1_000 });
    const h = createHarness();
    try {
      const native = makeSlider({ id: 'nat', latex: 'n=1', playing: true });
      h.playback.configure([
        native,
        makeSlider({ id: 'a', latex: 'a=0', animationSpeed: 1, playing: true }),
        makeSlider({ id: 'b', latex: 'b=0', animationMode: 'LOOP_FORWARD', playing: true }),
      ]);

      t.mock.timers.tick(50);
      assert.equal(h.writes.length, 1);
      assert.equal(h.writes[0].length, 2);
      assert.deepEqual(
        h.writes[0].map((p) => p.id),
        ['a', 'b'],
      );
      assert.equal(h.playback.project(native), native);
    } finally {
      h.playback.stop();
    }
  });

  it('projects metadata without mutating input or fabricating omitted fields', () => {
    const h = createHarness();
    try {
      h.playback.configure([
        makeSlider({ id: 'a', animationSpeed: 2, playing: false }),
        makeSlider({ id: 'b', animationMode: 'LOOP_FORWARD', playing: false }),
      ]);

      const readbackA = makeSlider({ id: 'a', latex: 'a=3.5', playing: false });
      const snapshotA = structuredClone(readbackA);
      const projA = h.playback.project(readbackA) as MathExpression;
      assert.deepEqual(readbackA, snapshotA);
      assert.equal(projA.latex, 'a=3.5');
      assert.equal(projA.animationSpeed, 2);
      assert.equal('animationMode' in projA, false);
      assert.equal(projA.playing, false);

      const projB = h.playback.project(
        makeSlider({ id: 'b', latex: 'b=1', playing: false }),
      ) as MathExpression;
      assert.equal(projB.animationMode, 'LOOP_FORWARD');
      assert.equal('animationSpeed' in projB, false);
    } finally {
      h.playback.stop();
    }
  });

  it('preserves pingpong phase when reconfigured unchanged and jumps on explicit value change', (t) => {
    t.mock.timers.enable({ apis: ['setInterval', 'Date'], now: 1_000 });
    const h = createHarness();
    try {
      const cfg = makeSlider({ animationSpeed: 1, playing: true });
      h.playback.configure([cfg]);

      // Advance past peak so dir becomes -1 (value = 3).
      t.mock.timers.tick(5_000);
      assert.equal(h.lastValue(), 3);

      // Reconfigure with matching value: keeps reversing direction (-1).
      h.playback.configure([makeSlider({ latex: 'a=3', animationSpeed: 1, playing: true })]);
      t.mock.timers.tick(1_000);
      assert.equal(h.lastValue(), 2);

      // Reconfigure with changed value: jumps to 0.5 while continuing in current direction (-1).
      h.playback.configure([makeSlider({ latex: 'a=0.5', animationSpeed: 1, playing: true })]);
      t.mock.timers.tick(500);
      assert.equal(h.lastValue(), 0);
    } finally {
      h.playback.stop();
    }
  });

  it('pauses, forgets removed entries, and stops cleanly including re-entrant stop inside write', (t) => {
    t.mock.timers.enable({ apis: ['setInterval', 'Date'], now: 1_000 });
    const h = createHarness();
    h.playback.configure([makeSlider({ animationMode: 'LOOP_FORWARD', playing: true })]);

    // Pause keeps metadata but stops writes.
    h.playback.configure([makeSlider({ animationMode: 'LOOP_FORWARD', playing: false })]);
    t.mock.timers.tick(500);
    assert.equal(h.writes.length, 0);
    assert.equal((h.playback.project(makeSlider()) as MathExpression).animationMode, 'LOOP_FORWARD');

    // Remove custom params forgets config.
    h.playback.configure([makeSlider()]);
    const raw = makeSlider({ playing: true });
    assert.equal(h.playback.project(raw), raw);

    // Re-entrant stop inside write skips stale changed().
    let changes = 0;
    const pb = new Playback(
      () => pb.stop(),
      () => {
        changes += 1;
      },
    );
    pb.configure([makeSlider({ animationMode: 'LOOP_FORWARD', playing: true })]);
    t.mock.timers.tick(50);
    assert.equal(changes, 0);
    assert.equal(pb.project(raw), raw);
  });

  it('stop() halts timers and forgets all config', (t) => {
    t.mock.timers.enable({ apis: ['setInterval', 'Date'], now: 1_000 });
    const h = createHarness();
    h.playback.configure([makeSlider({ animationSpeed: 2, playing: true })]);
    t.mock.timers.tick(250);
    const writesBeforeStop = h.writes.length;
    const changesBeforeStop = h.changes;
    assert.ok(writesBeforeStop > 0);

    h.playback.stop();
    t.mock.timers.tick(2_000);
    assert.equal(h.writes.length, writesBeforeStop);
    assert.equal(h.changes, changesBeforeStop);

    const readback = makeSlider({ latex: 'a=0', playing: false });
    assert.equal(h.playback.project(readback), readback);
  });
});

describe('Playback validation and atomicity', () => {
  it('rejects unsupported expressions, bounds, steps, modes, speeds, and duplicates', () => {
    const h = createHarness();
    const cases: Array<[string, GraphExpression[]]> = [
      ['non-scalar equation', [makeSlider({ latex: 'y=x^2', animationSpeed: 1 })]],
      ['reserved x', [makeSlider({ latex: 'x=1', animationSpeed: 1 })]],
      ['reserved e', [makeSlider({ latex: 'e=2', animationSpeed: 1 })]],
      ['reserved pi', [makeSlider({ latex: '\\pi=3', animationSpeed: 1 })]],
      ['symbolic rhs', [makeSlider({ latex: 'a=b+1', animationSpeed: 1 })]],
      ['symbolic min', [makeSlider({ sliderBounds: { min: '-k', max: '4' }, animationSpeed: 1 })]],
      ['symbolic max', [makeSlider({ sliderBounds: { min: '0', max: '\\pi' }, animationSpeed: 1 })]],
      ['inverted bounds', [makeSlider({ sliderBounds: { min: '4', max: '0' }, animationSpeed: 1 })]],
      ['zero-span bounds', [makeSlider({ sliderBounds: { min: '2', max: '2' }, animationSpeed: 1 })]],
      [
        'overflow span',
        [makeSlider({ sliderBounds: { min: '-1e308', max: '1e308' }, animationSpeed: 1 })],
      ],
      [
        'symbolic step',
        [makeSlider({ sliderBounds: { min: '0', max: '4', step: 'h' }, animationSpeed: 1 })],
      ],
      [
        'negative step',
        [makeSlider({ sliderBounds: { min: '0', max: '4', step: '-1' }, animationSpeed: 1 })],
      ],
      [
        'non-string step',
        [
          makeSlider({
            sliderBounds: { min: '0', max: '4', step: 1 as unknown as string },
            animationSpeed: 1,
          }),
        ],
      ],
      ['zero speed', [makeSlider({ animationSpeed: 0 })]],
      ['negative speed', [makeSlider({ animationSpeed: -2 })]],
      ['NaN speed', [makeSlider({ animationSpeed: Number.NaN })]],
      ['excessive speed', [makeSlider({ animationSpeed: 101 })]],
      ['unknown mode', [makeSlider({ animationMode: 'BOUNCE' as MathExpression['animationMode'] })]],
      ['null mode', [makeSlider({ animationMode: null as unknown as MathExpression['animationMode'] })]],
      ['non-boolean playing', [makeSlider({ animationSpeed: 1, playing: 'yes' as unknown as boolean })]],
      [
        'non-expression custom',
        [{ id: 't1', type: 'text', text: 'hi', animationSpeed: 1 } as unknown as GraphExpression],
      ],
      [
        'duplicate custom ids',
        [makeSlider({ id: 'dup', animationSpeed: 1 }), makeSlider({ id: 'dup', animationSpeed: 2 })],
      ],
    ];

    for (const [label, exprs] of cases) {
      assertUnsupported(() => h.playback.configure(exprs), label);
    }
    h.playback.stop();
  });

  it('keeps previously running timers intact when a later configure() fails validation', (t) => {
    t.mock.timers.enable({ apis: ['setInterval', 'Date'], now: 1_000 });
    const h = createHarness();
    try {
      h.playback.configure([makeSlider({ animationMode: 'LOOP_FORWARD', playing: true })]);
      assertUnsupported(
        () =>
          h.playback.configure([
            makeSlider({ animationMode: 'LOOP_FORWARD', playing: true }),
            makeSlider({ id: 'bad', latex: 'y=x', animationSpeed: 1, playing: true }),
          ]),
        'atomic failure',
      );
      t.mock.timers.tick(1_000);
      assert.equal(h.lastValue(), 1);
    } finally {
      h.playback.stop();
    }
  });
});

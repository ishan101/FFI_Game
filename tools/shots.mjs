/**
 * Named camera poses for the visual-regression / critic harness.
 *
 * Each shot is a pure description evaluated inside the page. `setup` runs with
 * the live game context so a shot can place the player, jump the game to a
 * later state, or force weather, then park the camera at an exact transform.
 *
 * Poses must be deterministic: no Math.random, no wall-clock time.
 */

export const SHOTS = [
  {
    name: 'establishing-wide',
    intent: 'Wide alpine vista. Judges silhouette, aerial perspective, sky, snow shading.',
    setup: `
      const { services, ctx } = g;
      const t = services.need('terrain');
      const p = services.need('player');
      p.teleport(new THREE.Vector3(0, t.height(0, -40), -40), Math.PI);
      services.get('cameraRig')?.setPose(
        new THREE.Vector3(46, t.height(46, 34) + 26, 34),
        new THREE.Vector3(0, t.height(0, -120) + 18, -120),
      );
    `,
  },
  {
    name: 'player-third-person',
    intent: 'Standard gameplay framing. Judges character quality, flag cloth, snow detail, contact shadows.',
    setup: `
      const { services } = g;
      const t = services.need('terrain');
      const p = services.need('player');
      p.teleport(new THREE.Vector3(0, t.height(0, -30), -30), Math.PI);
      services.get('cameraRig')?.setPose(
        new THREE.Vector3(3.4, t.height(3.4, -24) + 2.1, -24),
        new THREE.Vector3(0, t.height(0, -30) + 1.15, -30),
      );
    `,
  },
  {
    name: 'character-closeup',
    intent: 'Close on the boy and the flag. Judges materials, cloth folds, skin/fabric shading, AO.',
    setup: `
      const { services } = g;
      const t = services.need('terrain');
      const p = services.need('player');
      p.teleport(new THREE.Vector3(0, t.height(0, -30), -30), Math.PI * 0.75);
      services.get('cameraRig')?.setPose(
        new THREE.Vector3(1.5, t.height(1.5, -28.4) + 1.35, -28.4),
        new THREE.Vector3(0, t.height(0, -30) + 1.05, -30),
      );
    `,
  },
  {
    name: 'character-front',
    intent: 'The boy from the front, full figure. Judges silhouette, garment panelling, proportion.',
    setup: `
      const { services } = g;
      const t = services.need('terrain');
      const p = services.need('player');
      p.teleport(new THREE.Vector3(0, t.height(0, -30), -30), 0);
      services.get('cameraRig')?.setPose(
        new THREE.Vector3(0.55, t.height(0.55, -27.8) + 1.15, -27.8),
        new THREE.Vector3(0, t.height(0, -30) + 0.86, -30),
      );
    `,
  },
  {
    name: 'character-face',
    intent: 'Head and shoulders. Judges face geometry, eyes, skin, knitwear microstructure.',
    setup: `
      const { services } = g;
      const t = services.need('terrain');
      const p = services.need('player');
      p.teleport(new THREE.Vector3(0, t.height(0, -30), -30), 0.35);
      const base = t.height(0, -30);
      services.get('cameraRig')?.setPose(
        new THREE.Vector3(0.2, base + 1.33, -29.32),
        new THREE.Vector3(0, base + 1.29, -30),
      );
    `,
  },
  {
    name: 'checkpoint-quiz',
    intent: 'The four answer platforms with the question banner. Judges readability and staging.',
    setup: `
      const { services } = g;
      const t = services.need('terrain');
      const p = services.need('player');
      const d = services.need('director');
      const sp = d.spawnPoint(0);
      p.teleport(sp.position, sp.yaw);
      services.get('cameraRig')?.setPose(
        new THREE.Vector3(0, t.height(0, -78) + 7.5, -78),
        new THREE.Vector3(0, t.height(0, -98) + 1.5, -98),
      );
    `,
    /** Let the trigger fire so the HUD question is on screen. */
    settleFrames: 90,
  },
  {
    name: 'mid-jump',
    intent: 'Airborne between platforms. Judges animation, motion blur, particle spray.',
    setup: `
      const { services } = g;
      const t = services.need('terrain');
      const p = services.need('player');
      p.teleport(new THREE.Vector3(0, t.height(0, -90) + 2.6, -90), Math.PI);
      p.velocity.set(0, 5.2, -5.5);
      p.setState('jump');
      services.get('cameraRig')?.setPose(
        new THREE.Vector3(6.5, t.height(6.5, -84) + 3.6, -84),
        new THREE.Vector3(0, t.height(0, -90) + 2.6, -90),
      );
    `,
    settleFrames: 2,
  },
  {
    name: 'gate-approach',
    intent:
      'The segment-2 gate wall seen from the approach, on the route centre line. '
      + 'Judges whether the crossing points read at 20 m: portal towers, light '
      + 'columns, breadcrumb ribbons, jamb stripes.',
    setup: `
      const { services } = g;
      const t = services.need('terrain');
      const p = services.need('player');
      // 'the summit gate' band sits at z = -490 with lanes at x = +/- 3.4.
      p.teleport(new THREE.Vector3(0, t.height(0, -470), -470), Math.PI);
      services.get('cameraRig')?.setPose(
        new THREE.Vector3(0, t.height(0, -464) + 3.2, -464),
        new THREE.Vector3(0, t.height(0, -486) + 3.0, -486),
      );
    `,
  },
  {
    name: 'past-the-wall',
    intent:
      'Standing ONE STEP PAST a checkpoint rampart, framed by the live camera rig. '
      + 'This is the pose a play-tester photographed twice and read as the character '
      + 'being swallowed by the obstacle: the chase boom used to end up inside the '
      + '4.8 m wall right behind him. He must be clearly visible, whole.',
    setup: `
      const { services } = g;
      const t = services.need('terrain');
      const p = services.need('player');
      // cp3's rampart sits at z = -546; a metre past its uphill face.
      p.teleport(new THREE.Vector3(-2.4, t.height(-2.4, -549), -549), Math.PI);
    `,
    settleFrames: 150,
  },
  {
    name: 'mobile-checkpoint',
    intent:
      'Checkpoint 1 with the question live, framed by the LIVE camera rig rather '
      + 'than a hand-placed pose. Shoot this at --viewport=mobile: it is the frame '
      + 'a play-tester sent with "on mobile the character is just lost after '
      + 'checkpoint 1". The boy must be visible in it.',
    setup: `
      const { services } = g;
      const t = services.need('terrain');
      const p = services.need('player');
      // Walk in from the staging point so the quiz arms exactly as it does in play.
      p.teleport(new THREE.Vector3(0, t.height(0, -80), -80), Math.PI);
      g.input.setVirtualStick(0, 1);
    `,
    /** Long enough for the arming beat, the framing blend and the boom to settle. */
    settleFrames: 240,
  },
  {
    name: 'new-obstacles',
    intent:
      'The two new segment-2 mechanics in one frame: the plank (1.4 m timber span, '
      + 'z = -440) with the crevasse stones behind it (z = -455). Judges whether the '
      + 'obstacles read as different from each other and from the step bands.',
    setup: `
      const { services } = g;
      const t = services.need('terrain');
      const p = services.need('player');
      p.teleport(new THREE.Vector3(1.6, t.height(1.6, -432), -432), Math.PI);
      services.get('cameraRig')?.setPose(
        new THREE.Vector3(7.5, t.height(7.5, -428) + 5.2, -428),
        new THREE.Vector3(-2.5, t.height(-2.5, -450) + 2.2, -450),
      );
    `,
  },
  {
    name: 'gate-face',
    intent:
      'Nose to the gate wall at x = 0, exactly where a play-tester reported "the '
      + 'obstacle is very large and cannot be jumped on". Judges ice texture scale '
      + 'cues and whether the openings either side are obvious from here.',
    setup: `
      const { services } = g;
      const t = services.need('terrain');
      const p = services.need('player');
      p.teleport(new THREE.Vector3(0, t.height(0, -486), -486), Math.PI);
      services.get('cameraRig')?.setPose(
        new THREE.Vector3(0, t.height(0, -479) + 2.6, -479),
        new THREE.Vector3(0, t.height(0, -489) + 2.2, -489),
      );
    `,
  },
  {
    name: 'summit-flagpole',
    intent: 'The finale: flagpole revealed on the summit. Judges hero moment composition.',
    setup: `
      const { services, ctx } = g;
      ctx.events.emit('game:completed', undefined);
      const t = services.need('terrain');
      const d = services.need('director');
      const last = d.spawnPoint(d.totalCheckpoints - 1);
      const z = last.position.z - 48;
      const p = services.need('player');
      p.teleport(new THREE.Vector3(2.5, t.height(2.5, z + 4), z + 4), Math.PI);
      services.get('cameraRig')?.setPose(
        new THREE.Vector3(7.5, t.height(7.5, z + 12) + 4.5, z + 12),
        new THREE.Vector3(0, t.height(0, z) + 6, z),
      );
    `,
    settleFrames: 120,
  },
  {
    name: 'flag-hoisted',
    intent: 'Flag at the top of the pole, fully hoisted. The emotional payoff frame.',
    setup: `
      const { services, ctx } = g;
      ctx.events.emit('game:completed', undefined);
      const t = services.need('terrain');
      const d = services.need('director');
      const z = d.spawnPoint(d.totalCheckpoints - 1).position.z - 48;
      const flag = services.get('flag');
      const finale = g.system('finale');
      if (finale && flag) { flag.attachToPole(finale.poleObject, 8.9); flag.setHoistProgress(1); }
      services.get('cameraRig')?.setPose(
        new THREE.Vector3(4.2, t.height(4.2, z + 9) + 8.2, z + 9),
        new THREE.Vector3(0, t.height(0, z) + 8.4, z),
      );
    `,
    settleFrames: 150,
  },
  {
    name: 'backlit-sun',
    intent: 'Camera into the sun. Judges god rays, bloom, atmospheric scattering, lens response.',
    setup: `
      const { services } = g;
      const t = services.need('terrain');
      const sky = services.need('sky');
      const p = services.need('player');
      p.teleport(new THREE.Vector3(0, t.height(0, -50), -50), 0);
      const sd = sky.sunDirection;
      const eye = new THREE.Vector3(0, t.height(0, -50) + 1.6, -50);
      services.get('cameraRig')?.setPose(
        eye,
        eye.clone().addScaledVector(sd, 30),
      );
    `,
  },
];

/** Viewport presets. Mobile is portrait to exercise the touch layout. */
export const VIEWPORTS = {
  desktop: { width: 1600, height: 900, dpr: 1 },
  hd: { width: 1280, height: 720, dpr: 1 },
  mobile: { width: 414, height: 896, dpr: 2 },
};

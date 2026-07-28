import * as THREE from 'three';
import type { VerletCloth } from './VerletCloth';

/**
 * Renders a VerletCloth. The geometry holds WORLD-space positions and the mesh
 * transform is kept at identity (matrixAutoUpdate off), which means the mesh
 * needs no parent bookkeeping when the cloth is handed from a hand to a pole.
 *
 * Normals are recomputed from the simulated positions every frame, so lighting
 * follows the folds instead of sitting on a flat plane — the single most
 * important thing for making simulated cloth look lit rather than painted.
 *
 * Winding note: with the grid laid out as `fly` across and `down` down, the
 * front face normal is `down x fly`. That is the obverse of the flag (hoist on
 * the viewer's left, saffron on top), which is what makes a single texture on a
 * double-sided material correct on both faces.
 */
export class ClothMesh {
  readonly mesh: THREE.Mesh;
  readonly geometry: THREE.BufferGeometry;

  constructor(cloth: VerletCloth, material: THREE.Material, name: string) {
    const { cols, rows } = cloth;
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.BufferAttribute(cloth.pos, 3));
    const uv = new Float32Array(cloth.count * 2);
    for (let j = 0; j <= rows; j++) {
      for (let i = 0; i <= cols; i++) {
        const v = cloth.index(i, j);
        uv[v * 2] = i / cols;
        // v = 1 at the top row so texture row 0 (saffron) lands at the top.
        uv[v * 2 + 1] = 1 - j / rows;
      }
    }
    geo.setAttribute('uv', new THREE.BufferAttribute(uv, 2));

    const idx: number[] = [];
    for (let j = 0; j < rows; j++) {
      for (let i = 0; i < cols; i++) {
        const a = cloth.index(i, j);
        const b = cloth.index(i + 1, j);
        const c = cloth.index(i, j + 1);
        const d = cloth.index(i + 1, j + 1);
        idx.push(a, c, b, b, c, d);
      }
    }
    geo.setIndex(idx);
    geo.computeVertexNormals();
    // Generous static bounds: the positions are world space, so an accurate
    // sphere would have to be recomputed every frame for no benefit.
    geo.boundingSphere = new THREE.Sphere(new THREE.Vector3(), 1e6);

    this.geometry = geo;
    this.mesh = new THREE.Mesh(geo, material);
    this.mesh.name = name;
    this.mesh.matrixAutoUpdate = false;
    this.mesh.matrix.identity();
    this.mesh.castShadow = true;
    this.mesh.receiveShadow = true;
    this.mesh.frustumCulled = false;
  }

  /** Push simulated positions to the GPU and rebuild normals. */
  sync(): void {
    const pos = this.geometry.getAttribute('position') as THREE.BufferAttribute;
    pos.needsUpdate = true;
    this.geometry.computeVertexNormals();
  }

  dispose(): void {
    this.geometry.dispose();
  }
}

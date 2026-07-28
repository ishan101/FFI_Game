/** GLSL fragments shared across the post stack. */

/** Depth -> view space, normal reconstruction, misc colour utilities. */
export const GBUFFER_GLSL = /* glsl */ `
  /** Linear view-space distance from a non-linear depth sample. */
  float pfxViewZ(float depth, float near, float far) {
    float ndc = depth * 2.0 - 1.0;
    return (2.0 * near * far) / (far + near - ndc * (far - near));
  }

  /** Unproject to view space. invProj must be the *jittered* inverse, i.e.
   *  exactly the projection the depth buffer was rendered with. */
  vec3 pfxViewPos(vec2 uv, float depth, mat4 invProj) {
    vec4 ndc = vec4(uv * 2.0 - 1.0, depth * 2.0 - 1.0, 1.0);
    vec4 v = invProj * ndc;
    return v.xyz / v.w;
  }

  vec3 pfxWorldPos(vec3 viewPos, mat4 camWorld) {
    return (camWorld * vec4(viewPos, 1.0)).xyz;
  }

  /**
   * View-space normal from depth. Picks the nearer neighbour on each axis so
   * silhouettes do not generate a normal that faces 45 degrees into the void —
   * that is the classic source of AO haloes around characters.
   */
  vec3 pfxNormalFromDepth(sampler2D tDepth, vec2 uv, vec2 texel, mat4 invProj) {
    float c = texture2D(tDepth, uv).x;
    vec3 p = pfxViewPos(uv, c, invProj);
    float dl = texture2D(tDepth, uv - vec2(texel.x, 0.0)).x;
    float dr = texture2D(tDepth, uv + vec2(texel.x, 0.0)).x;
    float dd = texture2D(tDepth, uv - vec2(0.0, texel.y)).x;
    float du = texture2D(tDepth, uv + vec2(0.0, texel.y)).x;

    vec3 dx = abs(dr - c) < abs(dl - c)
      ? pfxViewPos(uv + vec2(texel.x, 0.0), dr, invProj) - p
      : p - pfxViewPos(uv - vec2(texel.x, 0.0), dl, invProj);
    vec3 dy = abs(du - c) < abs(dd - c)
      ? pfxViewPos(uv + vec2(0.0, texel.y), du, invProj) - p
      : p - pfxViewPos(uv - vec2(0.0, texel.y), dd, invProj);

    vec3 n = cross(dx, dy);
    float l = length(n);
    return l > 1e-9 ? n / l : vec3(0.0, 0.0, 1.0);
  }

  float pfxLuma(vec3 c) { return dot(c, vec3(0.2126, 0.7152, 0.0722)); }

  /** Interleaved gradient noise — cheap, temporally stable per-frame offset. */
  float pfxIGN(vec2 p, float frame) {
    p += frame * 5.588238;
    return fract(52.9829189 * fract(0.06711056 * p.x + 0.00583715 * p.y));
  }

  vec3 pfxLinearToSRGB(vec3 c) {
    c = max(c, vec3(0.0));
    return mix(c * 12.92, pow(c, vec3(0.4166667)) * 1.055 - 0.055, step(vec3(0.0031308), c));
  }
`;

/**
 * ACES filmic, Stephen Hill's fitted RRT+ODT. The Narkowicz one-liner is
 * cheaper but clips saturated highlights to hue-shifted mush, which is exactly
 * what happens to a warm sun over blue-white snow.
 */
export const ACES_GLSL = /* glsl */ `
  const mat3 PFX_ACES_IN = mat3(
    0.59719, 0.07600, 0.02840,
    0.35458, 0.90834, 0.13383,
    0.04823, 0.01566, 0.83777
  );
  const mat3 PFX_ACES_OUT = mat3(
     1.60475, -0.10208, -0.00327,
    -0.53108,  1.10813, -0.07276,
    -0.07367, -0.00605,  1.07602
  );
  vec3 pfxRRTODT(vec3 v) {
    vec3 a = v * (v + 0.0245786) - 0.000090537;
    vec3 b = v * (0.983729 * v + 0.4329510) + 0.238081;
    return a / b;
  }
  vec3 pfxACES(vec3 col) {
    col = PFX_ACES_IN * col;
    col = pfxRRTODT(col);
    col = PFX_ACES_OUT * col;
    return clamp(col, 0.0, 1.0);
  }
`;

/** Catmull-Rom history sampling for TAA. Bilinear history is what makes naive
 *  TAA look like vaseline; this keeps the accumulated image sharp. */
export const CATMULL_GLSL = /* glsl */ `
  vec4 pfxCatmullRom(sampler2D tex, vec2 uv, vec2 size, vec2 texel) {
    vec2 samplePos = uv * size;
    vec2 texPos1 = floor(samplePos - 0.5) + 0.5;
    vec2 f = samplePos - texPos1;

    vec2 w0 = f * (-0.5 + f * (1.0 - 0.5 * f));
    vec2 w1 = 1.0 + f * f * (-2.5 + 1.5 * f);
    vec2 w2 = f * (0.5 + f * (2.0 - 1.5 * f));
    vec2 w3 = f * f * (-0.5 + 0.5 * f);

    vec2 w12 = w1 + w2;
    vec2 offset12 = w2 / max(w12, vec2(1e-5));

    vec2 texPos0 = (texPos1 - 1.0) * texel;
    vec2 texPos3 = (texPos1 + 2.0) * texel;
    vec2 texPos12 = (texPos1 + offset12) * texel;

    vec4 result = vec4(0.0);
    result += texture2D(tex, vec2(texPos0.x,  texPos0.y))  * w0.x * w0.y;
    result += texture2D(tex, vec2(texPos12.x, texPos0.y))  * w12.x * w0.y;
    result += texture2D(tex, vec2(texPos3.x,  texPos0.y))  * w3.x * w0.y;
    result += texture2D(tex, vec2(texPos0.x,  texPos12.y)) * w0.x * w12.y;
    result += texture2D(tex, vec2(texPos12.x, texPos12.y)) * w12.x * w12.y;
    result += texture2D(tex, vec2(texPos3.x,  texPos12.y)) * w3.x * w12.y;
    result += texture2D(tex, vec2(texPos0.x,  texPos3.y))  * w0.x * w3.y;
    result += texture2D(tex, vec2(texPos12.x, texPos3.y))  * w12.x * w3.y;
    result += texture2D(tex, vec2(texPos3.x,  texPos3.y))  * w3.x * w3.y;
    return result;
  }
`;

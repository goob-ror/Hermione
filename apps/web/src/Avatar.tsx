export type AvatarState = 'idle' | 'listening' | 'thinking' | 'speaking' | 'happy' | 'concerned';

/** A drawn stand-in until the Live2D character moves in (phase 3). It takes the same states. */
export function Avatar({ state = 'idle', large = false }: { state?: AvatarState; large?: boolean }) {
  return (
    <div className={`avatar-scene ${large ? 'avatar-large' : ''} state-${state}`} aria-hidden="true">
      <div className="avatar-halo" />
      <div className="portrait">
        <div className="hair-back" />
        <div className="neck" />
        <div className="face">
          <span className="eye eye-left" />
          <span className="eye eye-right" />
          <span className="nose" />
          <span className="mouth" />
        </div>
        <div className="hair-top" />
        <div className="hair-side hair-side-left" />
        <div className="hair-side hair-side-right" />
        <div className="collar" />
        <div className="shoulders" />
      </div>
    </div>
  );
}

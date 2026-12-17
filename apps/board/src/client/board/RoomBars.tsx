import { Tooltip } from '@mattstack/tui-kit';
import type { Room } from './room.ts';

/** Four bars for how much room someone has, the reason on hover or when the
    row is reached by keyboard. */
export function RoomBars({ room }: { room: Room }) {
  return (
    <Tooltip className="tui-room" tip={room.text} focusHost='[role="menuitem"]'>
      <svg
        className="tui-room-bars"
        data-level={room.level}
        role="img"
        aria-label={room.text}
        width={15}
        height={10}
        viewBox="0 0 15 10"
      >
        {[1, 2, 3, 4].map(bar => (
          <rect
            key={bar}
            data-on={bar <= room.level || undefined}
            x={(bar - 1) * 4}
            width={3}
            height={10}
            rx={1}
          />
        ))}
      </svg>
    </Tooltip>
  );
}

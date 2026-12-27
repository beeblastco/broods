"use client";

import { Popover } from "@base-ui/react/popover";
import { memo } from "react";

// Memoised: the usage row re-renders on every tween frame, and the text never changes.
export const HelpMark = memo(function HelpMark({
  text,
}: {
  text: string;
}): React.JSX.Element {
  return (
    // A popover, not a tooltip: a tooltip never opens on touch.
    <Popover.Root>
      <Popover.Trigger
        openOnHover
        aria-label="Help"
        className="relative cursor-help rounded-sm text-sm text-muted-foreground after:absolute after:-inset-2"
        onClick={(event) => event.stopPropagation()}
      >
        ?
      </Popover.Trigger>
      <Popover.Portal>
        <Popover.Positioner side="top" sideOffset={4} className="isolate z-50">
          <Popover.Popup
            onClick={(event) => event.stopPropagation()}
            className="w-fit max-w-64 origin-(--transform-origin) rounded-md bg-foreground px-2 py-1 text-sm text-pretty text-background motion-pop duration-fast outline-hidden data-instant:duration-0"
          >
            <Popover.Description>{text}</Popover.Description>
          </Popover.Popup>
        </Popover.Positioner>
      </Popover.Portal>
    </Popover.Root>
  );
});

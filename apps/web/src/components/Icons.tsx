import type { ReactNode } from "react";

/** Small inline stroke icons (currentColor). Kept as React elements — never raw HTML. */
function Svg({ size = 16, children, viewBox = "0 0 24 24" }: { size?: number; children: ReactNode; viewBox?: string }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox={viewBox}
      fill="none"
      stroke="currentColor"
      strokeWidth={1.8}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      focusable="false"
    >
      {children}
    </svg>
  );
}

export const LockIcon = ({ size = 13 }: { size?: number }) => (
  <Svg size={size}>
    <rect x="5" y="11" width="14" height="9" rx="2" />
    <path d="M8 11V8a4 4 0 0 1 8 0v3" />
  </Svg>
);

export const PinIcon = ({ size = 12 }: { size?: number }) => (
  <Svg size={size}>
    <path d="M12 17v5" />
    <path d="M9 3h6l-1 6 3 3v2H7v-2l3-3-1-6Z" />
  </Svg>
);

export const CloseIcon = ({ size = 16 }: { size?: number }) => (
  <Svg size={size}>
    <path d="M6 6l12 12M18 6L6 18" />
  </Svg>
);

export const SearchIcon = ({ size = 14 }: { size?: number }) => (
  <Svg size={size}>
    <circle cx="11" cy="11" r="6.5" />
    <path d="m16 16 4 4" />
  </Svg>
);

export const ShieldIcon = ({ size = 15 }: { size?: number }) => (
  <Svg size={size}>
    <path d="M12 3 4.5 6v5.5c0 4.4 3.1 7.9 7.5 9.5 4.4-1.6 7.5-5.1 7.5-9.5V6L12 3Z" />
    <path d="m9 12 2 2 4-4" />
  </Svg>
);

export const BoltIcon = ({ size = 15 }: { size?: number }) => (
  <Svg size={size}>
    <path d="M13 2 4.5 13.5H11L10 22l8.5-11.5H12L13 2Z" />
  </Svg>
);

export const BrainIcon = ({ size = 15 }: { size?: number }) => (
  <Svg size={size}>
    <path d="M9 4a3 3 0 0 0-3 3 3 3 0 0 0-2 5.3A3 3 0 0 0 6.5 18 3 3 0 0 0 12 20V5a2 2 0 0 0-3-1Z" />
    <path d="M15 4a3 3 0 0 1 3 3 3 3 0 0 1 2 5.3A3 3 0 0 1 17.5 18 3 3 0 0 1 12 20" />
  </Svg>
);

export const SunIcon = ({ size = 15 }: { size?: number }) => (
  <Svg size={size}>
    <circle cx="12" cy="12" r="4" />
    <path d="M12 2v2.5M12 19.5V22M2 12h2.5M19.5 12H22M5 5l1.8 1.8M17.2 17.2 19 19M19 5l-1.8 1.8M6.8 17.2 5 19" />
  </Svg>
);

export const MoonIcon = ({ size = 15 }: { size?: number }) => (
  <Svg size={size}>
    <path d="M20 14.5A8 8 0 0 1 9.5 4 8.5 8.5 0 1 0 20 14.5Z" />
  </Svg>
);

export const CommandIcon = ({ size = 14 }: { size?: number }) => (
  <Svg size={size}>
    <path d="M7 7h10v10H7z" />
    <path d="M7 7a2 2 0 1 0-2-2v2h2ZM17 7a2 2 0 1 1 2-2v2h-2ZM7 17a2 2 0 1 0-2 2v-2h2ZM17 17a2 2 0 1 1 2 2v-2h-2Z" />
  </Svg>
);

export const PlugIcon = ({ size = 15 }: { size?: number }) => (
  <Svg size={size}>
    <path d="M9 2v5M15 2v5" />
    <path d="M6 7h12v3a6 6 0 0 1-12 0V7Z" />
    <path d="M12 16v6" />
  </Svg>
);

export const GraphIcon = ({ size = 15 }: { size?: number }) => (
  <Svg size={size}>
    <circle cx="6" cy="6" r="2.5" />
    <circle cx="18" cy="8" r="2.5" />
    <circle cx="11" cy="18" r="2.5" />
    <path d="m8 7 7.5 0M7 8l3 8M17 10l-4.5 6" />
  </Svg>
);

export const ChatIcon = ({ size = 15 }: { size?: number }) => (
  <Svg size={size}>
    <path d="M4 5h16v11H9l-5 4V5Z" />
  </Svg>
);

export const ApproveIcon = ({ size = 15 }: { size?: number }) => (
  <Svg size={size}>
    <circle cx="12" cy="12" r="9" />
    <path d="m8.5 12.5 2.5 2.5 4.5-5" />
  </Svg>
);

export const RefreshIcon = ({ size = 14 }: { size?: number }) => (
  <Svg size={size}>
    <path d="M20 11a8 8 0 0 0-14.5-4.5L4 8M4 4v4h4M4 13a8 8 0 0 0 14.5 4.5L20 16M20 20v-4h-4" />
  </Svg>
);

export const SendIcon = ({ size = 15 }: { size?: number }) => (
  <Svg size={size}>
    <path d="M21 3 10.5 13.5M21 3l-6.5 18-4-8-8-4L21 3Z" />
  </Svg>
);

export const SparkIcon = ({ size = 14 }: { size?: number }) => (
  <Svg size={size}>
    <path d="M12 3v4M12 17v4M3 12h4M17 12h4M5.6 5.6l2.8 2.8M15.6 15.6l2.8 2.8M18.4 5.6l-2.8 2.8M8.4 15.6l-2.8 2.8" />
  </Svg>
);

export const CopyIcon = ({ size = 13 }: { size?: number }) => (
  <Svg size={size}>
    <rect x="9" y="9" width="11" height="11" rx="2" />
    <path d="M5 15V6a2 2 0 0 1 2-2h9" />
  </Svg>
);

export const TrashIcon = ({ size = 13 }: { size?: number }) => (
  <Svg size={size}>
    <path d="M4 7h16M9 7V5a1 1 0 0 1 1-1h4a1 1 0 0 1 1 1v2M6 7l1 12a2 2 0 0 0 2 2h6a2 2 0 0 0 2-2l1-12M10 11v6M14 11v6" />
  </Svg>
);

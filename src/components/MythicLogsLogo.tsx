import React from 'react';

interface MythicLogsLogoProps {
  size?: number;
  className?: string;
  showText?: boolean;
}

export const MythicLogsLogo: React.FC<MythicLogsLogoProps> = ({
  size = 36,
  className = '',
  showText = true,
}) => {
  const isElectron =
    typeof window !== 'undefined' &&
    Boolean((window as unknown as { electronAPI?: { isElectron?: boolean } }).electronAPI?.isElectron || window.location.protocol === 'file:');
  const prefix = isElectron ? '.' : '';

  return (
    <div className={`flex items-center gap-2.5 select-none ${className}`}>
      {/* Official 3D Mythic Keystone Hex Monogram Emblem */}
      <div
        className="relative shrink-0 flex items-center justify-center transition-[width,height] duration-300 ease-out"
        style={{ width: `${size}px`, height: `${size}px` }}
      >
        <img
          src={`${prefix}/brand/mythiclogs-emblem.webp`}
          alt="MythicLogs"
          width={217}
          height={256}
          fetchPriority="high"
          decoding="async"
          className="w-full h-full object-contain drop-shadow-[0_0_14px_rgba(168,85,247,0.45)] transition-transform duration-300 group-hover:scale-105"
          onError={(e) => {
            const img = e.currentTarget;
            if (!img.dataset.fallbackApplied) {
              img.dataset.fallbackApplied = '1';
              img.src = `${prefix}/brand/mythiclogs-emblem.png`;
            }
          }}
        />
      </div>

      {/* Brand Wordmark */}
      {showText && (
        <div className="flex flex-col">
          <div className="flex items-center gap-1 leading-none">
            <span className="font-black tracking-tight text-white text-lg sm:text-xl">
              Mythic
            </span>
            <span className="font-black tracking-tight text-transparent bg-clip-text bg-gradient-to-r from-purple-400 via-purple-300 to-indigo-300 text-lg sm:text-xl">
              Logs
            </span>
            {/* Live Indicator Dot */}
            <span className="relative flex h-2 w-2 ml-0.5">
              <span className="animate-ping absolute inline-flex h-full w-full rounded-full bg-purple-400 opacity-75"></span>
              <span className="relative inline-flex rounded-full h-2 w-2 bg-purple-500"></span>
            </span>
          </div>
          <span className="text-[10px] font-semibold text-zinc-400 tracking-wider uppercase mt-0.5">
            Combat Analytics
          </span>
        </div>
      )}
    </div>
  );
};

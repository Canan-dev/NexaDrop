import React from 'react';
import { Monitor, Globe } from 'lucide-react';
import { getAvatarGradient, getInitials } from '../lib/format';

interface AvatarProps {
  name: string;
  photo?: string;
  seed: string;
  size?: number;
  deviceType?: 'desktop' | 'web';
  showDeviceBadge?: boolean;
}

export const Avatar: React.FC<AvatarProps> = ({
  name,
  photo,
  seed,
  size = 76,
  deviceType,
  showDeviceBadge = false
}) => {
  return (
    <div style={{ position: 'relative', width: size, height: size, flexShrink: 0 }}>
      <div
        className="avatar-circle"
        style={{
          width: size,
          height: size,
          background: getAvatarGradient(seed || name),
          fontSize: Math.round(size * 0.34)
        }}
      >
        {photo ? <img src={photo} alt={name} draggable={false} /> : getInitials(name)}
      </div>
      {showDeviceBadge && deviceType && (
        <div className="avatar-device-badge" title={deviceType === 'desktop' ? 'NexaDrop Desktop' : 'Chrome Web / PWA'}>
          {deviceType === 'desktop' ? <Monitor size={12} /> : <Globe size={12} />}
        </div>
      )}
    </div>
  );
};

import React, { useEffect, useRef, useState } from 'react';
import { Camera, X, Check } from 'lucide-react';
import type { UserProfile } from '../types';
import { compressImageFileTo180Jpeg } from '../lib/image';
import { Avatar } from './Avatar';

interface ProfileEditorModalProps {
  profile: UserProfile;
  onSave: (updated: UserProfile) => void;
  onClose: () => void;
}

export const ProfileEditorModal: React.FC<ProfileEditorModalProps> = ({
  profile,
  onSave,
  onClose
}) => {
  const [name, setName] = useState(profile.name);
  const [phone, setPhone] = useState(profile.phone);
  const [photo, setPhoto] = useState(profile.photo);
  const [processingPhoto, setProcessingPhoto] = useState(false);
  const [photoError, setPhotoError] = useState('');
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  const handleFileChange = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;

    setProcessingPhoto(true);
    setPhotoError('');
    try {
      const jpegDataUrl = await compressImageFileTo180Jpeg(file, 180, 0.82);
      setPhoto(jpegDataUrl);
    } catch {
      setPhotoError('Could not process that image. Please try another photo.');
    } finally {
      setProcessingPhoto(false);
    }
  };

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    if (processingPhoto) return;

    const updated: UserProfile = {
      ...profile,
      name: name.trim() || 'NexaDrop User',
      phone: phone.trim(),
      photo
    };
    onSave(updated);
    onClose();
  };

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <form
        className="glass-modal modal-card"
        onClick={(e) => e.stopPropagation()}
        onSubmit={handleSubmit}
      >
        <div className="modal-header">
          <div>
            <h3>Your Profile</h3>
            <p style={{ fontSize: 12, color: 'var(--text-secondary)', marginTop: 2 }}>
              Saved on this device — no login required
            </p>
          </div>
          <button type="button" className="close-circle" onClick={onClose} aria-label="Close">
            <X size={16} />
          </button>
        </div>

        {/* Profile Photo Picker */}
        <div className="cropper-stage">
          <button
            type="button"
            style={{
              position: 'relative',
              background: 'transparent',
              border: 'none',
              padding: 0,
              cursor: 'pointer'
            }}
            onClick={() => fileInputRef.current?.click()}
            aria-label="Choose profile photo"
          >
            <Avatar
              name={name || 'NexaDrop User'}
              photo={photo}
              seed={profile.id}
              size={120}
            />
            <div
              style={{
                position: 'absolute',
                bottom: 2,
                right: 2,
                width: 36,
                height: 36,
                borderRadius: '50%',
                background: 'linear-gradient(135deg, #0a84ff, #5e5ce6)',
                border: '2px solid rgba(255,255,255,0.65)',
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'center'
              }}
            >
              <Camera size={16} color="#fff" />
            </div>
          </button>

          <button
            type="button"
            className="glass-pill icon-btn"
            onClick={() => fileInputRef.current?.click()}
            disabled={processingPhoto}
          >
            <Camera size={14} />
            {processingPhoto ? 'Optimizing…' : photo ? 'Change Photo' : 'Choose Photo'}
          </button>

          {photoError && (
            <p style={{ fontSize: 12, color: '#ff9c96', textAlign: 'center' }}>{photoError}</p>
          )}

          <input
            ref={fileInputRef}
            type="file"
            accept="image/*"
            style={{ display: 'none' }}
            onChange={handleFileChange}
          />
        </div>

        {/* Name Input */}
        <div className="field-group">
          <label htmlFor="nd-name">Name</label>
          <input
            id="nd-name"
            className="glass-input"
            type="text"
            value={name}
            maxLength={48}
            placeholder="e.g., Canan"
            onChange={(e) => setName(e.target.value)}
            autoComplete="name"
          />
        </div>

        {/* Phone Number Input */}
        <div className="field-group">
          <label htmlFor="nd-phone">Phone Number</label>
          <input
            id="nd-phone"
            className="glass-input"
            type="tel"
            value={phone}
            maxLength={28}
            placeholder="e.g., +256 7XX XXX XXX"
            onChange={(e) => setPhone(e.target.value)}
            autoComplete="tel"
          />
        </div>

        {/* Save Button */}
        <button
          type="submit"
          className="glass-btn primary"
          style={{ width: '100%' }}
          disabled={processingPhoto}
        >
          <Check size={16} /> Save
        </button>
      </form>
    </div>
  );
};

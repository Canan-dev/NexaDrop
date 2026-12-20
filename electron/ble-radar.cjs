/**
 * NexaDrop BLE Discovery Radar module.
 * Uses optional @stoprocent/noble when installed and supported by the host Bluetooth adapter;
 * gracefully falls back to LAN/WebSocket discovery when no native BLE radio/module is present.
 */
class BleRadar {
  constructor({ onPeerFound } = {}) {
    this.onPeerFound = onPeerFound || (() => {});
    this.available = false;
    this.scanning = false;
    this.state = 'standby';
    this.message = 'BLE radar standby (using high-speed LAN & WebSocket discovery).';
    this.noble = null;
  }

  async start() {
    try {
      // Optional native BLE dependency — never crashes if absent
      // eslint-disable-next-line global-require
      this.noble = require('@stoprocent/noble');
      this.available = true;
      this.noble.on('stateChange', (state) => {
        this.state = state;
        if (state === 'poweredOn') {
          this.noble.startScanning([], true);
          this.scanning = true;
          this.message = 'BLE radar actively scanning for nearby NexaDrop beacons.';
        } else {
          this.scanning = false;
          this.message = `Bluetooth adapter state: ${state}`;
        }
      });
      this.noble.on('discover', (peripheral) => {
        const localName = peripheral.advertisement?.localName || '';
        if (localName.startsWith('NexaDrop:')) {
          this.onPeerFound({
            bleId: peripheral.id,
            label: localName.replace('NexaDrop:', ''),
            rssi: peripheral.rssi
          });
        }
      });
    } catch {
      this.available = false;
      this.scanning = false;
      this.state = 'lan-mode';
      this.message = 'BLE module not installed on this build — LAN/WebSocket radar is active.';
    }
    return this.getStatus();
  }

  stop() {
    if (this.noble && this.scanning) {
      try {
        this.noble.stopScanning();
      } catch {}
      this.scanning = false;
    }
  }

  getStatus() {
    return {
      available: this.available,
      scanning: this.scanning,
      state: this.state,
      message: this.message
    };
  }
}

module.exports = { BleRadar };

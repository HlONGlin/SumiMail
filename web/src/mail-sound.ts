let audio: AudioContext | undefined;

export function prepareSound() {
  audio ??= new AudioContext();
  if (audio.state !== 'running') void audio.resume().catch(() => {});
}

export function playMailSound() {
  if (!audio || audio.state !== 'running') return;
  const time = audio.currentTime;
  const tone = audio.createOscillator();
  const volume = audio.createGain();
  tone.frequency.value = 840;
  volume.gain.setValueAtTime(0.001, time);
  volume.gain.exponentialRampToValueAtTime(0.12, time + 0.006);
  volume.gain.exponentialRampToValueAtTime(0.001, time + 0.08);
  tone.connect(volume).connect(audio.destination);
  tone.start(time);
  tone.stop(time + 0.08);
  tone.onended = () => { tone.disconnect(); volume.disconnect(); };
}

---
title: Audio processing
summary: Loudness, compressor, equalizer and limiter
category: Broadcasting
audience: admin
---
Processing applies to the whole station and to all outputs that convert the format.

## Order of the steps
Input gain, filters, equalizer, compressor, loudness, stereo width, output gain and finally the limiter.

## What each step does
| Step | When it helps | A sensible start |
|---|---|---|
| Loudness | songs differ in loudness | −16 LUFS |
| Compressor | listening in cars and noise | −18 dB, ratio 2 : 1 |
| Low cut filter | microphone rumble | 30 to 80 Hz |
| Equalizer | changing the colour of the sound | changes up to 3 dB |
| Limiter | protection against distortion | −1 dB, keep it on |

## Steps
1. Start with loudness and the limiter only.
2. Listen on ordinary speakers and on headphones.
3. Add one step at a time and compare the result each time.

If the studio already uses its own processor, keep only the limiter here. Compressing twice sounds tired.

Saving a change briefly disconnects listeners, see *Outputs and formats*.

## Master_Me
A complete processing chain in one. It levels the loudness, adjusts the tone and watches the peaks. Choose a preset (streaming, podcast, EBU R128, speech, music) and the target loudness. Change single controls only when you know what they do. Turn off the separate compressor, AGC and multiband processing when you use it.

## Different processing for speech and music
Turn on **Different processing for speech** and set only what should differ for speech. The server recognises what is playing and changes over after the time you set. The top of the page shows what it has just recognised. A presenter talking over music may count as music.

## Comparison before and after
Click **Compare before and after** and choose the length, 30 seconds is enough. You get two recordings of the same moment and their numbers: loudness, dynamics, peaks, tone and stereo. The broadcast is not interrupted. A comparison deletes itself after 30 days.

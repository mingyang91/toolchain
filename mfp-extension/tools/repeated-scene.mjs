// Two copies of the same encoded four seconds. The PNG is exactly the
// frame at 1 s and 5 s, with no audio to break the tie.
export function repeatedScene(ffmpeg) {
  ffmpeg(
    "-f",
    "lavfi",
    "-i",
    "nullsrc=s=384x256:r=2:d=4",
    "-vf",
    "geq=lum='126+46*sin((X+N*Y/7)/12)+48*cos((Y+N*X/8)/10)+24*sin((X+Y*N)/16)':cb='128+78*sin(Y/17+N)':cr='128+86*cos(X/15-N)',fps=10",
    "-c:v",
    "libx264",
    "-crf",
    "15",
    "-g",
    "10",
    "-bf",
    "0",
    "-an",
    "unit.mp4",
  );
  ffmpeg("-stream_loop", "1", "-i", "unit.mp4", "-c", "copy", "twice.mp4");
  ffmpeg("-ss", "1", "-i", "twice.mp4", "-frames:v", "1", "equal-shot.png");
}

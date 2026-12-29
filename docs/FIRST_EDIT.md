# Cut two shots to the beat

[Français](FIRST_EDIT.fr.md) · [Back to AMV Studio AI](../README.md) · [Install on Windows](INSTALLATION.md#windows-desktop-installation) or [Ubuntu](INSTALLATION.md#linux-desktop-installation)

In *Last Train*, we cut from a train crossing a bridge to its reflection in the passenger’s eye. The cut lands on a snare hit. Try it with the two silent four-second clips below and a track you have permission to use. Pick a passage with a clear drum beat.

[Train on the bridge · MP4](https://github.com/yumeruw/amv-studio-ai-preview/raw/refs/heads/main/docs/brand/train.mp4) · [Reflection in the eye · MP4](https://github.com/yumeruw/amv-studio-ai-preview/raw/refs/heads/main/docs/brand/eye.mp4) · [Download the full demo](https://github.com/yumeruw/amv-studio-ai-preview/raw/refs/heads/main/docs/brand/last-train-en.mp4)

## Set up the project

The first time you open the app, choose **Essential editing**. If it offers to install FFmpeg and FFprobe, click **Install and verify**. You can finish this edit without downloading any AI models.

1. From the home screen, choose **Create or open a project**, then **New project**.
2. Name your project, click **Create project** and choose a folder.
3. In the **Media library**, click **Import media** and select your videos and music. To add another file, click the **+** next to *Media library*.

Keep the original files where they are. The `.amvproj` file stores their locations.

![Last Train open in Montage, with the media library, preview and timeline tracks](brand/edit-en.webp)

## Land the cut on the snare

1. Drag the music to the start of the timeline. Place the wide shot at the same starting point on a video track. If you need a track, click the **+** next to *Timeline* and choose **New video track**.
2. Select the video clip. Press `Space` to play. Listen for a snare hit in the first three seconds and press `Space` again to pause on it. Use `←` and `→` to move one frame at a time. Look for the start of the spike in the audio waveform.
3. Press `Ctrl+B` to split the selected clip. Click the piece on the right and press `Delete`. The music track stays intact.
4. Drag the close-up onto the same track, right up against the end of the wide shot.

Play it back from a second before the cut. If the close-up feels late, try bringing it in two frames earlier. Use `Ctrl+Z` to undo an edit.

If dialogue in your own footage drowns out the music, right-click the video clip and choose **Mute this clip**.

## Export the MP4

Check where the music ends. If it runs past the last frame, move the playhead to the end of the video, select the audio clip and press `Ctrl+B`. Delete the extra piece to avoid a stretch of black at the end.

Save your project with `Ctrl+S`. Click **Export**, keep the project settings and leave audio on **AAC**. Click **Browse…**, choose a new name such as `Last Train 01.mp4`, then click **Start export**. When it finishes, open the MP4 and listen to the cut again.

## Find two shots in a longer video

Open **Shot review** from your project. Click **Add videos…**, leave only **Detect shots** checked and choose **FFmpeg** under **Advanced settings**. Click **Start analysis**.

Click a thumbnail to watch the shot, then **Add shot to montage** to use it. If that button is missing, open Shot review from a project. The home screen also lets you browse shots without opening an edit.

![Last Train in Shot review, with the selected shot in the player](brand/shots-en.webp)

## Try a different cut in AI Studio

Create a second project to compare versions. **Add to timeline** places the proposed edit and its soundtrack after the last clip on your timeline.

For a longer song, use a larger pool of footage. In **AI Studio**, click **Choose a file…** to pick the song. If Librosa is unavailable, select **Built-in analysis (Rust)**. Under **Videos to use**, select your footage or click **Files…** to add more.

Once the music analysis finishes and you’ve selected your footage, click **Create edit**. Watch where the Studio cuts from one shot to the next. Click **Try a variation** for another take or **Add to timeline** to fine-tune the cuts by hand. Export uses the clips in *Montage*.

![The soundtrack and proposed shots for Last Train in AI Studio](brand/studio-en.webp)

# Cut two shots to the beat

[Français](FIRST_EDIT.fr.md) · [Back to AMV Studio AI](../README.md) · [Install on Windows](INSTALLATION.md#windows-desktop-installation) or [Ubuntu](INSTALLATION.md#linux-desktop-installation)

[Download Last Train and its media (ZIP, 10.6 MB)](https://github.com/yumeruw/amv-studio-ai-preview/raw/refs/heads/main/docs/brand/Last-Train.zip)

Extract the archive into a folder of your choice. Open `Last-Train.amvproj` from the home screen. Keep `Last-Train.mp4` and `Last-Train.wav` next to the project. If the app asks to read the media, check the filenames before granting access.

Press `Space` to play. The first cut lands at **1.50 seconds**, on frame 45. The train leaves the bridge and reappears in the passenger’s eye. The project contains eight shots in nine seconds. You can [export the clip](#export-the-mp4) right away.

To make this cut by hand, start an empty project and download the two silent four-second shots below. Use `Last-Train.wav` or a track you have permission to use. Pick a passage with a clear drum beat.

[Train on the bridge · MP4](https://github.com/yumeruw/amv-studio-ai-preview/raw/refs/heads/main/docs/brand/train.mp4) · [Reflection in the eye · MP4](https://github.com/yumeruw/amv-studio-ai-preview/raw/refs/heads/main/docs/brand/eye.mp4) · [Download the full demo](https://github.com/yumeruw/amv-studio-ai-preview/raw/refs/heads/main/docs/brand/last-train-en.mp4)

## Set up the project

The first time you open the app, choose **Essential editing**. If it offers to install FFmpeg and FFprobe, click **Install and verify**. You can finish this edit without downloading any AI models.

1. From the home screen, choose **Create or open a project**, then **New project**.
2. Name your project, click **Create project** and choose a folder.
3. In the **Media library**, click **Import media** and select your videos and music. To add another file, click the **+** next to *Media library*.

Keep the original files where they are. The `.amvproj` file stores their locations.

In the supplied project, move the playhead to 6.5 seconds. The shortest shots last half a second. The last shot, with the passenger facing the setting sun, holds for three seconds. Play the second half of the edit to hear the music fade.

![At 6.5 seconds the passenger faces the sunset. The eighth clip on V1 runs from 6 to 9 seconds.](brand/edit-en.webp)

## Land the cut on the snare

1. Drag the music to the start of the timeline. Place the wide shot at the same starting point on a video track. If you need a track, click the **+** next to *Timeline* and choose **New video track**.
2. Select the video clip. Press `Space` to play. Listen for a snare hit in the first three seconds and press `Space` again to pause on it. Use `←` and `→` to move one frame at a time. Look for the start of the spike in the audio waveform.
3. Press `Ctrl+B` to split the selected clip. Click the piece on the right and press `Delete`. The music track stays intact.
4. Drag the close-up onto the same track, right up against the end of the wide shot.

Play from a second before the cut. If the close-up feels late, undo your edits with `Ctrl+Z` and step back two frames before you split the clip again. [Listen to three versions of this cut](https://github.com/yumeruw/amv-studio-ai-preview/raw/refs/heads/main/docs/brand/three-cuts.mp4) to compare.

If dialogue in your own footage drowns out the music, right-click the video clip and choose **Mute this clip**.

## Export the MP4

Check where the music ends. If it runs past the last frame, move the playhead to the end of the video, select the audio clip and press `Ctrl+B`. Delete the extra piece to avoid a stretch of black at the end.

Save your project with `Ctrl+S`. Click **Export**, keep the project settings and leave audio on **AAC**. Click **Browse…**, choose a new name such as `Last Train 01.mp4`, then click **Start export**. When it finishes, open the MP4 and listen to the cut again.

## Find two shots in a longer video

Try this with `Last-Train.mp4` from the ZIP. It contains all eight shots before editing and runs for 24 seconds.

Open **Shot review** from your project. Click **Add videos…**, leave only **Detect shots** checked and choose **FFmpeg** under **Advanced settings**. Click **Start analysis**.

In the source file, the reflection runs from 3 to 6 seconds. Click **Shot 2** to watch it, then **Add shot to montage** below the player. If that button is missing, open Shot review from a project. You can also browse shots from the home screen without opening an edit.

![Shot 2 is selected in the bottom row. Use the controls below the player to check the neighbouring shots or add the reflection to the edit.](brand/shots-en.webp)

## Try a different cut in AI Studio

Start an empty project to compare versions. **Add to timeline** places the proposed edit and its soundtrack after the last clip on your timeline.

Use both media files from the ZIP to try this. For a longer song, use a larger pool of footage. In **AI Studio**, click **Choose a file…** to pick the song. If Librosa is unavailable, select **Built-in analysis (Rust)**. Under **Videos to use**, select your footage or click **Files…** to add more.

Under **Art direction**, start with **Cut pace** at 50%. Once the music analysis finishes and you’ve selected your footage, click **Create edit**. Move the slider to the right for more frequent cuts. Your result may differ from the demo.

To keep a shot, click its thumbnail under the music and choose **Lock**. Look for the padlock on the second thumbnail in the screenshot. It tells you the reflection will stay in place when you click **Try a variation**.

![Cut pace is set to 50% on the right. The second shot under the waveform has a padlock.](brand/studio-en.webp)

When you’re happy with the cut, click **Add to timeline**. Open **Montage** and look at the end of the timeline for the new clips. This is the timeline the app exports.

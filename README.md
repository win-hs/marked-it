# Marked-it!

Trail camera photo and video marker that runs entirely in the browser. Open one photo or video,
cover the camera's own stamp with a box, add the date and time, text, arrows, circles and mosaics
(in videos these three can follow a moving animal) and your own logo, then download.
Files and the logo never leave your computer.

自動相機照片／影片標記網頁：開一個檔案，用方框蓋掉相機字條，加上時間、文字、箭頭、圓圈和馬賽克（影片裡這三種都能追蹤移動的動物）和自己的 Logo，再下載。檔案和 Logo 都只在你的瀏覽器裡處理，不會上傳。

Live: https://win-hs.github.io/marked-it/

- Photos: JPG, PNG · Videos: MP4, MOV
- Output: `original_marked.jpg / .png / .mp4`; JPG keeps its EXIF, MP4 keeps its sound and recording time
- Videos: every item can be set to show only for part of the clip; Snapshot saves the current frame as a JPG
- Everything on the picture can be dragged and resized; the layout is reused for the next file
- Video saving needs Chrome or Edge (WebCodecs)
- `sample/trailcam-sample.mp4` is a made-up night clip (drawn by a script, not real footage) for trying it out
- The page counts visits (Google Analytics and a visit counter); your files are never sent anywhere

Built with [Mediabunny](https://mediabunny.dev/) (video) and [piexifjs](https://github.com/hMatoba/piexifjs) (EXIF).

# Verify Rockchip media device access

Run these checks before merging the privilege change and repeat them after Argo CD syncs it. Reserve a maintenance window: all three Deployments use `Recreate`. A ready pod or a working playback URL alone cannot distinguish hardware use from software fallback.

## Prepare the baseline

Use the same test user, files, bitrate, and concurrency in both runs. Use 60–120 second SDR and HDR10 clips that require an actual video transcode. The Immich clips must exceed the configured bitrate policy; keep encode settings unchanged. For Immich, also prepare an image with a clear face of a consenting test subject already enrolled in the test account. Use byte-distinct copies for the two phases (change container/image metadata, not video packets or pixels) to avoid upload deduplication. Use a dedicated Jellyfin user token with video transcoding enabled and an Immich API key with `asset.upload`, `asset.view`, and `asset.read` permissions. Revoke the test credentials when done.

Set `KC`, `NODE`, `J_NS`, `J_DEPLOY`, `I_NS`, `I_SERVER`, and `I_ML` to the kube context, Rockchip node, namespaces, and Deployment names. Set `JELLYFIN_URL` and `IMMICH_URL` to HTTPS base URLs without trailing slashes, `J_USER` to the playback user's ID, and `I_OWNER` to the Immich test user's ID. Run the following in Bash with `kubectl`, `jq`, `curl`, Python 3, and `ffprobe`. Keep the output directory private. Do not use shell tracing or publish raw logs or playlists.

```bash
umask 077
OUT=$(mktemp -d)
printf 'Evidence directory: %s\n' "$OUT"
START=$(date -u +%Y-%m-%dT%H:%M:%SZ)
read -rsp 'Jellyfin user token: ' J_TOKEN; echo
read -rsp 'Immich API key: ' I_KEY; echo
k() { kubectl --context "$KC" "$@"; }
jcurl() { printf 'X-Emby-Token: %s\n' "$J_TOKEN" | curl -fsS --max-time 120 -H @- "$@"; }
icurl() { printf 'x-api-key: %s\n' "$I_KEY" | curl -fsS --max-time 120 -H @- "$@"; }
```

Capture each workload's idle state. Use this sampler during each active fixture as well: run it in a separate terminal on the appropriate Deployment before triggering the fixture. The command lines distinguish hardware encoders and filters from fallback attempts.

```bash
snapshot() {
  k -n "$1" exec "deploy/$2" -- sh -c '
    grep -E "^(Uid|Gid|Groups|Cap|Seccomp)" /proc/1/status
    ls -ln /dev/dri /dev/mali* /dev/mpp_service /dev/rga /dev/dma_heap* /dev/video* 2>/dev/null || :
    for dir in /config /media /cache /data /data/upload /data/encoded-video /data/thumbs; do
      [ ! -d "$dir" ] || stat -c "%u:%g %a %n" "$dir"
    done
    i=0
    while [ "$i" -lt "$1" ]; do
      ls -l /proc/*/fd 2>/dev/null | grep " -> /dev/" || :
      for f in /proc/[0-9]*/comm; do
        if read -r comm < "$f" && [ "$comm" = ffmpeg ]; then
          tr "\000" " " < "${f%/comm}/cmdline"; echo
        fi
      done
      i=$((i + 1))
      [ "$i" -eq "$1" ] || sleep 0.2
    done' -- "$3"
}
snapshot "$J_NS" "$J_DEPLOY" 1 > "$OUT/jellyfin-idle.txt"
snapshot "$I_NS" "$I_SERVER" 1 > "$OUT/immich-server-idle.txt"
snapshot "$I_NS" "$I_ML" 1 > "$OUT/immich-ml-idle.txt"
# During a fixture, repeat with 300 samples and a distinct output filename.
```

The idle baseline showed no open media devices. Jellyfin had UID/GID `505:505`, supplemental groups `44 105 505 5200`, no effective capabilities, and configured RKMPP hardware encoding and tonemapping. Its logs showed RKMPP decoding, RGA filtering, and `mjpeg_rkmpp` trickplay, not playback FPS. Both Immich containers ran as `0:0`. The server had RKMPP decode and HEVC encode configured; fourteen hardware transcode starts matched fourteen completions with no retries in the sampled logs. The service uses Mali OpenCL for eligible HDR tonemapping. ML loaded RKNN CLIP and face models; the existing NPU plugin allocates `/dev/dri/renderD129`. ML has no OpenCL ICD and does not use ArmNN or OpenCL for inference.

Before merging, record the actual active FD set. The proposed device rules allow `renderD128`, `mpp_service`, `rga`, `mali0`, and `dma_heap/system` for both transcoders, with the root-only `dma_heap/cma` for Immich Server. `renderD129` is the only ML allocation. Some driver setup opens are too brief for FD sampling; if hardware jobs or the allowlist cannot be verified, keep the change in draft. Investigate discrepancies before changing either permissions or the device rules.

## Jellyfin: force playback transcodes

Set `J_ITEM` to an SDR fixture item ID, then repeat with the HDR10 item. Start the active FD sampler first. The API call returns an HLS URL; requesting real segments starts FFmpeg. Strip query tokens and reject cross-origin playlist links before sending the auth header.

```bash
jurl() {
  printf '%s\n%s\n' "$1" "$2" | python3 -c '
import sys
from urllib.parse import parse_qsl, urlencode, urljoin, urlsplit, urlunsplit
base, link = sys.stdin.read().splitlines()
u = urlsplit(urljoin(base, link))
b = urlsplit(base)
if (u.scheme, u.netloc) != (b.scheme, b.netloc):
    sys.exit("Unexpected HLS origin")
q = [(k, v) for k, v in parse_qsl(u.query, keep_blank_values=True) if k.lower() != "api_key"]
print(urlunsplit(u._replace(query=urlencode(q), fragment="")))'
}
profile=$(jq -nc --arg user "$J_USER" '{UserId:$user, MaxStreamingBitrate:3000000,
  EnableDirectPlay:false, EnableDirectStream:false, EnableTranscoding:true,
  AllowVideoStreamCopy:false, AllowAudioStreamCopy:false, SubtitleStreamIndex:-1,
  DeviceProfile:{Name:"Rockchip QA", MaxStreamingBitrate:3000000, DirectPlayProfiles:[],
    TranscodingProfiles:[{Container:"ts", Type:"Video", VideoCodec:"h264", AudioCodec:"aac",
      Protocol:"hls", Context:"Streaming", MaxAudioChannels:"2", MinSegments:2}]}}')
master=$(jcurl -H 'Content-Type: application/json' --data-binary "$profile" \
  "$JELLYFIN_URL/Items/$J_ITEM/PlaybackInfo" | jq -er \
  '[.MediaSources[] | select(.SupportsTranscoding and .TranscodingUrl != null)][0].TranscodingUrl')
master=$(jurl "$JELLYFIN_URL/" "$master")
variant=$(jcurl "$master" | awk 'NF && !/^#/ && !seen++ {sub(/\r$/, ""); print}')
variant=$(jurl "$master" "$variant")
segments=$(jcurl "$variant" | awk 'NF && !/^#/ && ++n<=3 {sub(/\r$/, ""); print}')
while IFS= read -r segment; do
  [ -n "$segment" ] || break
  segurl=$(jurl "$variant" "$segment") || break
  jcurl "$segurl" -o /dev/null || break
  printf 'Read HLS segment\n'
done <<< "$segments"
```

Require three successful segment downloads. Save the matching FFmpeg transcode log from Dashboard → Logs, including stream mapping, the hardware decoder/encoder, RGA/OpenCL filters when used by the input, and sustained `fps=`/`speed=` after startup. An `fps=` filter option is not a throughput measurement. Record the range from three runs per fixture; wait for playback to finish between runs and verify each log came from a new FFmpeg invocation, not cached segments. After the rollout, require the same codec, filters, and playback result, with sustained FPS and speed within the baseline range. Any software fallback that was not present in the baseline fails this check.

## Immich: upload, encode, thumbnail, and run ML

Start the active FD sampler on both Immich Deployments before uploading. Set `I_VIDEO` and `I_IMAGE` to the local fixtures. Repeat the video case with SDR and HDR inputs.

```bash
upload() {
  icurl -F "assetData=@$1" -F "fileCreatedAt=$START" -F "fileModifiedAt=$START" \
    "$IMMICH_URL/api/assets" | jq -er 'select(.status == "created") | .id'
}
video=$(upload "$I_VIDEO")
image=$(upload "$I_IMAGE")
```

Use Administration → Jobs and the server log to wait for the upload's video conversion, thumbnail, smart search and face jobs to finish. Require `Transcoding video <test-asset-id> with RKMPP-accelerated encoding and decoding` and its matching `Successfully encoded` message. Check for retries in the same time window: Immich may log success after software fallback. Require the sampled FFmpeg command or DEBUG log for that file to show the same `hevc_rkmpp` path and, for the HDR fixture, `tonemap_opencl` as applicable in the baseline. Record elapsed time from the two log timestamps.

```bash
icurl "$IMMICH_URL/api/assets/$video/video/playback" -o "$OUT/playback.mp4"
ffprobe -v error -select_streams v:0 \
  -show_entries stream=codec_name,width,height,pix_fmt,color_primaries,color_transfer \
  -of json "$OUT/playback.mp4" > "$OUT/video-probe.json"
for id in "$video" "$image"; do
  icurl "$IMMICH_URL/api/assets/$id/thumbnail?size=thumbnail" -o "$OUT/$id-thumb"
  test -s "$OUT/$id-thumb" || break
done
icurl "$IMMICH_URL/api/assets/$image" | jq -e '.people | length > 0'
# Substitute a query that matches the test image in the test account.
icurl -H 'Content-Type: application/json' --data '{"query":"a portrait"}' \
  "$IMMICH_URL/api/search/smart" | jq -e --arg id "$image" '.assets.items | any(.id == $id)'
```

Check ML logs since `$START` for RKNN model loading and successful predictions without CPU fallback or device errors. A warm model may not emit another load message; use the running ML container's startup logs and the prediction during the test window. Record the output properties above, the matching FFmpeg arguments, and the numeric owner/group/mode of the test output and thumbnail files. The paths are under `/data/encoded-video` and `/data/thumbs`, nested by user and the asset ID's first two pairs of characters:

```bash
k -n "$I_NS" exec "deploy/$I_SERVER" -- sh -c '
  video=$1; image=$2; owner=$3
  v1=$(printf %.2s "$video"); v2=$(printf %.2s "${video#??}")
  i1=$(printf %.2s "$image"); i2=$(printf %.2s "${image#??}")
  stat -c "%u:%g %a %n" "/data/encoded-video/$owner/$v1/$v2/$video.mp4" \
    /data/thumbs/"$owner/$i1/$i2/$image"_*
' -- "$video" "$image" "$I_OWNER" > "$OUT/immich-file-ownership.txt"
```

Require the same encoded properties, ownership/mode, ML backend and job results as the baseline, and encode time within the baseline repeat-run range. Confirm both files have usable thumbnails and smart search returns the image. Do not accept a successful download of the original as an encoded result.

## Rollout and rollback

1. Complete the baseline above before merging. In the window, let Argo CD sync and wait for the node-scoped device plugin and all three Deployments to become ready. Check the two RKMPP extended resources and the existing `rock-chips.com/rknpu` in `k get node "$NODE" -o json | jq '.status.allocatable'`; all three should have quantity `1`. The two Recreate Deployments requesting RKMPP can remain Pending while the plugin registers.
2. Start a fresh evidence directory and repeat the tests with fresh uploads. Confirm `privileged` is false, the UID/GID/groups and saved file modes match, and the active hardware devices match the baseline. `Seccomp: 0` should remain unchanged for the media containers. Directory hostPath mounts can still list other devices; confirm `/dev/dri/renderD129` and `/dev/video0` cannot be opened from the transcoders, and `/dev/dri/renderD128` cannot be opened from ML. Use `(: < "$device") 2>/dev/null` inside the appropriate container and distinguish a missing path from a listed-but-denied one. Check for restarts, scheduling failures, and OOM kills; remeasure plugin resources after 14 days.
3. If the plugin cannot register, a required job fails or falls back, the device set differs, or file access regresses, revert the merged change on the default branch. Let Argo CD restore the privileged workload templates and prune the added DaemonSet. Wait for rollout and rerun the same fixtures. Do not change owners, groups, or permissions to rescue the rollout.

# Model Market · Blocked cards

Compared Linger `63e3769efa11ceccca35f03360d735ce911f2773` with `e7b0324671eef1ac15ae74c8ad5ea20c3fdfa30d` using the same 46 synthetic computer profiles. Each profile went through the Daemon status mapper, gateway snapshot validation and TeamHub view projection. Chromium rendered the Settings › Models page with the product client. The browser expanded every card and clicked each enabled download button. Intercepted requests returned 202 locally. No physical computers, model downloads, driver installations or inference were involved.

## Results

| Current catalog sample | Before | After |
| --- | ---: | ---: |
| Variant rows | 1,668 | 1,668 |
| Cards | 580 | 580 |
| Driver hints where updating would still leave the variant too large | 13 | 0 |
| Missing library hints where installing it would still leave the variant too large | 1 | 0 |
| Generic unavailable hints hiding a reported memory limit | 6 | 0 |
| Valid driver hints in the positive controls | 4 | 4 |
| Download requests with enough free memory to load | 151 | 151 |
| Download requests requiring memory to be freed before loading | 20 | 20 |
| Groups with only prefetchable variants too large to run | 215 | 215 |
| Groups with no prefetchable variants | 194 | 194 |

The 20 corrected cards span nine profiles. The other 560 were identical. All 171 requests kept the same method, path, model ID and body. All 409 blocked cards stayed without a download action. The host-wide guidance and card order were unchanged.

## Matched renders

These are English captures of the same expanded cards with the info icon hovered. Chromium 159 used a 1024 × 740 viewport, device scale 1.25 and reduced motion. Each image shows the same area relative to the selected row. The Memory, Download and Context figures describe the displayed variant.

| Profile | Before | After |
| --- | --- | --- |
| Linux x64, 6 GiB GPU, older driver | ![Driver advice](driver-before.png) | ![Qwen4 memory limit](driver-after.png) |
| Linux x64, 6 GiB GPU, missing system library | ![Runtime advice](runtime-before.png) | ![Inkling memory limit](runtime-after.png) |
| Linux ARM64, 6 GiB GPU | ![Generic unavailability](platform-before.png) | ![Qwen4 memory limit](platform-after.png) |

## Controls and limits

- Four driver-blocked variants became eligible when replayed with a newer driver. Three had enough free memory to load immediately. Linux LFM on an 8 GiB GPU still needed free memory. Replaying the single upgraded Windows rows selected the specified variants. Recomputing the full catalog made multiple Windows 12 GiB Qwen4 variants eligible, and both builds selected the existing tier preference, IQ3_S, ahead of Q4.
- On a 32 GiB Mac with 10 GiB free on the target volume, both builds selected the smaller Inkling IQ2. The roomier and split-volume controls kept Q4. Separate installed Q4 snapshots retained their idle and running states and agent binding. The stop confirmation was opened and dismissed.
- The no-GPU profile sent no download requests. Seven Setup profiles kept the same defaults, disabled choices and manual selection events.
- Two older catalog inputs were replayed separately across the same profiles. All 580 cards and 171 requests in the earlier comparison build, and all 555 cards and 170 requests with the pinned runtime, stayed unchanged. Among the 20 corresponding groups, the earlier build still led with 13 driver, one library and six generic hints. The pinned runtime already showed memory on 15 and retained two driver, one library and two generic hints. Those older inputs do not establish which blocked engines would fit after an upgrade. This fix requires an explicit, uniquely top-ranked memory diagnosis from the Computer and makes no capacity estimates.

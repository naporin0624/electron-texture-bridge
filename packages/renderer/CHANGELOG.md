# Changelog

## [0.19.0](https://github.com/naporin0624/electron-texture-bridge/compare/renderer-v0.18.1...renderer-v0.19.0) (2026-12-14)


### ⚠ BREAKING CHANGES

* **renderer:** bindSharedTextureReceiver now requires a second argument { registry }. Create it once per renderer process with createSharedTextureBindingRegistry() and pass it to every bind.

### Features

* **bench:** port Genovese A/B bench with a pre-push regression check ([8fda92d](https://github.com/naporin0624/electron-texture-bridge/commit/8fda92dd31b0e3d443ec1c78ed5c979a0e208d90))
* **bench:** port Genovese A/B bench with a pre-push regression check ([d255266](https://github.com/naporin0624/electron-texture-bridge/commit/d255266d7754afb3e889c1f1db81d5254a58682c))
* **renderer:** add first-match runner for frame source plugins ([5293ccd](https://github.com/naporin0624/electron-texture-bridge/commit/5293ccd9dc38765d8099e74a2889cb588aed4d3a))
* **renderer:** add frame source error classes ([4717fe3](https://github.com/naporin0624/electron-texture-bridge/commit/4717fe3c5465be9c70910c8e2a343283b8b418c0))
* **renderer:** add frame source router ([d0dec1d](https://github.com/naporin0624/electron-texture-bridge/commit/d0dec1dcbb439883b7120a4920c2ad0c7fa88580))
* **renderer:** add local frame source plugin ([582c872](https://github.com/naporin0624/electron-texture-bridge/commit/582c8727c24b1363bd0fb9a07ccaa1a6e81544e7))
* **renderer:** add sender frame source plugin with shared receivers ([193bb44](https://github.com/naporin0624/electron-texture-bridge/commit/193bb440a54070254f939f48d03032c1aaa048c0))
* **renderer:** correctFrameSize option; run the size correction on Windows only ([e4563cd](https://github.com/naporin0624/electron-texture-bridge/commit/e4563cd5c404b33db92d5cae50154aa398aca1cc))
* **renderer:** export createSenderFrameSourceWith and SenderFrameSourceDeps ([cda6fcf](https://github.com/naporin0624/electron-texture-bridge/commit/cda6fcf54e6af1bf925772f5a33967f417e30480))
* **renderer:** export frame source router and plugins ([9a369fb](https://github.com/naporin0624/electron-texture-bridge/commit/9a369fb48b026d4dda886e19abebaa03cd2f182f))
* **renderer:** expose the current preview failure as previewFailure ([91a9ba7](https://github.com/naporin0624/electron-texture-bridge/commit/91a9ba743ceb33a6d08c528c5105eeb65dc6de25))
* **renderer:** frame source plugins with prefix routing and reducer lifecycles ([8f240ec](https://github.com/naporin0624/electron-texture-bridge/commit/8f240ecac1102a8828b26e4128989a004adcf84f))
* **renderer:** inject the shared texture binding registry ([ab74e20](https://github.com/naporin0624/electron-texture-bridge/commit/ab74e2019dab692291d1999dcb79f8df4a02dab4)), closes [#263](https://github.com/naporin0624/electron-texture-bridge/issues/263)
* **renderer:** report preview failures through a bridge event ([99907b4](https://github.com/naporin0624/electron-texture-bridge/commit/99907b4668429ba3ff36cb16d5e48be03c275ad4))
* **renderer:** report preview failures through a bridge event ([6918178](https://github.com/naporin0624/electron-texture-bridge/commit/69181780e1e996137aa0089c85119ddb58809011)), closes [#253](https://github.com/naporin0624/electron-texture-bridge/issues/253)


### Bug Fixes

* **core:** document NtHandleRangeError and re-export it from renderer ([c3fa11c](https://github.com/naporin0624/electron-texture-bridge/commit/c3fa11cce43f54fe923a3209e81a30c7d18e60f3))
* **core:** reject NT handles outside the safe integer range instead of rounding them ([aafbda6](https://github.com/naporin0624/electron-texture-bridge/commit/aafbda6587f13529e16fc5ee1307af9571f05814))
* **native,renderer:** report natively dropped push frames to JS once per state change ([0e902b5](https://github.com/naporin0624/electron-texture-bridge/commit/0e902b516afee0a8e8e89b128d59c4bb60662727)), closes [#220](https://github.com/naporin0624/electron-texture-bridge/issues/220)
* **native,renderer:** resolve MSAA sRGB Spout senders; report natively dropped push frames to JS ([92c31a9](https://github.com/naporin0624/electron-texture-bridge/commit/92c31a9ffb8c2716b3d26861041d1fa074b3b3c0))
* **renderer:** address review of the codedSize correction ([35baff0](https://github.com/naporin0624/electron-texture-bridge/commit/35baff074ddd483d083727d42d5f628f4c33c076))
* **renderer:** admit a sender connection only after its forward exists ([205a19f](https://github.com/naporin0624/electron-texture-bridge/commit/205a19fab094e9f25148939cffd1776abfd4f255))
* **renderer:** announce the breaker stop even when the triggering error emit throws ([3874561](https://github.com/naporin0624/electron-texture-bridge/commit/3874561d105806d0af828bf3e706707eccb49e46))
* **renderer:** announce the breaker stop even when the triggering error emit throws ([ba96e22](https://github.com/naporin0624/electron-texture-bridge/commit/ba96e22f64b2ac9bfd94b3079d9f33b58cce6b86)), closes [#172](https://github.com/naporin0624/electron-texture-bridge/issues/172)
* **renderer:** back off failed preview loads and report a failure run once ([#291](https://github.com/naporin0624/electron-texture-bridge/issues/291)) ([b55cecd](https://github.com/naporin0624/electron-texture-bridge/commit/b55cecda484fc99fb8236a1d892b87f3c792b976))
* **renderer:** close the held frame on every dispatch path; model [#115](https://github.com/naporin0624/electron-texture-bridge/issues/115) in the spec ([0545d22](https://github.com/naporin0624/electron-texture-bridge/commit/0545d220c6c672e85fc3d0b3995f1b5ebb7257af))
* **renderer:** close the held frame on every dispatch path; model [#115](https://github.com/naporin0624/electron-texture-bridge/issues/115) in the spec ([7bba6e3](https://github.com/naporin0624/electron-texture-bridge/commit/7bba6e348705944175830ef4ee2753aa0d97b6a7))
* **renderer:** correct the window size from the painted codedSize ([6847034](https://github.com/naporin0624/electron-texture-bridge/commit/6847034cb569b19b08e88682c301a3bd32d1ee05))
* **renderer:** correct the window size from the painted codedSize ([#111](https://github.com/naporin0624/electron-texture-bridge/issues/111)) ([2fa52b6](https://github.com/naporin0624/electron-texture-bridge/commit/2fa52b6079a7956ed6c386587b0feb2c56b7d369))
* **renderer:** count breaker failures only while the receiver runs ([#287](https://github.com/naporin0624/electron-texture-bridge/issues/287)) ([12b8ecd](https://github.com/naporin0624/electron-texture-bridge/commit/12b8ecd6c7299250062eebedbc380e62b4dae25e))
* **renderer:** count breaker failures only while the receiver runs ([#287](https://github.com/naporin0624/electron-texture-bridge/issues/287)) ([b9fbe0b](https://github.com/naporin0624/electron-texture-bridge/commit/b9fbe0b83652811a0e8847e326b2c5d9bda8a2a6))
* **renderer:** dispose every frame source plugin even when one throws ([6ec3e71](https://github.com/naporin0624/electron-texture-bridge/commit/6ec3e71ed875ff25363680e75dc326c2bd393d78))
* **renderer:** dispose the bridge when rendererUrl fails to load ([c5febcb](https://github.com/naporin0624/electron-texture-bridge/commit/c5febcbf4678b99b77af79fd0e354aaf25fbf72b))
* **renderer:** dispose the bridge when rendererUrl fails to load ([a3278ce](https://github.com/naporin0624/electron-texture-bridge/commit/a3278ceefeb22e0115a978bc21ce93190e2b0f01)), closes [#119](https://github.com/naporin0624/electron-texture-bridge/issues/119)
* **renderer:** dispose the bridge when the resize rollback sender also fails ([34bfce2](https://github.com/naporin0624/electron-texture-bridge/commit/34bfce2eafb5e835fed1c1c9e96cd98a06c2411d))
* **renderer:** dispose the bridge when the resize rollback sender also fails ([c5c2228](https://github.com/naporin0624/electron-texture-bridge/commit/c5c22284311c7981a9472661059211c35e7cf04f)), closes [#116](https://github.com/naporin0624/electron-texture-bridge/issues/116)
* **renderer:** docs and messages from the [#298](https://github.com/naporin0624/electron-texture-bridge/issues/298) / [#293](https://github.com/naporin0624/electron-texture-bridge/issues/293) / [#304](https://github.com/naporin0624/electron-texture-bridge/issues/304) follow-ups ([8f56188](https://github.com/naporin0624/electron-texture-bridge/commit/8f56188cf2a2869c34d191781ed7e617548ca55f))
* **renderer:** drive TextureBridgeImpl from a Live | Disposed reducer ([#257](https://github.com/naporin0624/electron-texture-bridge/issues/257)) ([477552a](https://github.com/naporin0624/electron-texture-bridge/commit/477552a43b9609a033f5e89fe64c87130ddc1a2b))
* **renderer:** drive TextureBridgeImpl from a Live | Disposed reducer (R8b) ([030a429](https://github.com/naporin0624/electron-texture-bridge/commit/030a429e71e55518e53b1042f9dd2a1730d06485))
* **renderer:** drop the held frame once a newer frame is fanned out ([a9ed8c5](https://github.com/naporin0624/electron-texture-bridge/commit/a9ed8c5258fddfa44862a7ed1c800cf661f3e22c))
* **renderer:** drop the held frame once a newer frame is fanned out ([7e4f736](https://github.com/naporin0624/electron-texture-bridge/commit/7e4f7366a5d02173a28bb7337fc6efce544838b6)), closes [#115](https://github.com/naporin0624/electron-texture-bridge/issues/115)
* **renderer:** expose a failing preview load through previewFailure ([#291](https://github.com/naporin0624/electron-texture-bridge/issues/291)) ([248073d](https://github.com/naporin0624/electron-texture-bridge/commit/248073dc2ef58e010bb665af520c1c25a3b5a0fc))
* **renderer:** hand a target its queued frame even when a listener throws ([053154a](https://github.com/naporin0624/electron-texture-bridge/commit/053154a0557650d0531fbb63a73af187f9a0a340))
* **renderer:** hand a target its queued frame even when a listener throws ([28f5b71](https://github.com/naporin0624/electron-texture-bridge/commit/28f5b719ba58b6370fb8618f7c8e0f4492d28a2c)), closes [#165](https://github.com/naporin0624/electron-texture-bridge/issues/165)
* **renderer:** hand off the queued frame even when releasing the import throws ([14289a3](https://github.com/naporin0624/electron-texture-bridge/commit/14289a38c9923fb73df6beeb653a1faa24073510))
* **renderer:** keep a throwing onFps / onError from stopping the broadcast ([4728900](https://github.com/naporin0624/electron-texture-bridge/commit/47289008d70d03611ca6cbafef451df3fdd9023c))
* **renderer:** keep neverthrow types out of the public frame source declarations ([dee81f7](https://github.com/naporin0624/electron-texture-bridge/commit/dee81f74f1dcf6088179ea663df643f0af4313b6))
* **renderer:** keep one receiver per key when the factory re-enters connect ([5ac4606](https://github.com/naporin0624/electron-texture-bridge/commit/5ac4606e9f5cfd8264175c6995d2cafe0dad0b35))
* **renderer:** keep one receiver per key when the factory re-enters connect ([3b99399](https://github.com/naporin0624/electron-texture-bridge/commit/3b9939909094cb19d488b6deb8b3b6429fb1c2c5)), closes [#292](https://github.com/naporin0624/electron-texture-bridge/issues/292)
* **renderer:** keep the new preview window when the old one's "closed" arrives late ([0865a19](https://github.com/naporin0624/electron-texture-bridge/commit/0865a19c95397eba6f208c09115d1a451f2de685))
* **renderer:** keep the new preview window when the old one's "closed" arrives late ([1eae3d1](https://github.com/naporin0624/electron-texture-bridge/commit/1eae3d1538f7e20cd94c29b417f7cbec2a2b3ee0)), closes [#114](https://github.com/naporin0624/electron-texture-bridge/issues/114)
* **renderer:** keep the original message in PreviewLoadError; document load failures in the JSDoc ([#291](https://github.com/naporin0624/electron-texture-bridge/issues/291)) ([35472e9](https://github.com/naporin0624/electron-texture-bridge/commit/35472e9bba47ee07b107e2a45dacc05e8403b1d2))
* **renderer:** keep the R8b paint path allocation-light ([#257](https://github.com/naporin0624/electron-texture-bridge/issues/257)) ([4776738](https://github.com/naporin0624/electron-texture-bridge/commit/47767386ea4d1cb84c516b58e8c5466c04cfe364))
* **renderer:** leave an unspecified flipY to the receiver's platform default ([752e71a](https://github.com/naporin0624/electron-texture-bridge/commit/752e71ab28d3c3892be5687521a8bd4efb4d2274))
* **renderer:** re-export SenderInfo for SenderFrameSourceDeps ([a648709](https://github.com/naporin0624/electron-texture-bridge/commit/a64870968ee5ea25e7ed5be93a1b037040680d59))
* **renderer:** record a send's outcome even when releasing its import throws ([e2030c8](https://github.com/naporin0624/electron-texture-bridge/commit/e2030c8e184c7dfa21c7fe4d9067f7190da0d83e))
* **renderer:** record a send's outcome even when releasing its import throws ([a9054cd](https://github.com/naporin0624/electron-texture-bridge/commit/a9054cd6d894538c96b4ed5f8aa36a19c054ebb3)), closes [#175](https://github.com/naporin0624/electron-texture-bridge/issues/175)
* **renderer:** refuse connect on a disposed frame source router ([455a9d7](https://github.com/naporin0624/electron-texture-bridge/commit/455a9d7c8b0b8f0c0421e430daa49b9adb7056bc))
* **renderer:** reject an invalid receive mode in createSharedTextureReceiver ([e379bb3](https://github.com/naporin0624/electron-texture-bridge/commit/e379bb385f80c0ca987c7e307439f84c3f102de2))
* **renderer:** reject an invalid receive mode in createSharedTextureReceiver ([bcc8e5a](https://github.com/naporin0624/electron-texture-bridge/commit/bcc8e5a9e8e97784dbb5fc5bcf00120950693d8f)), closes [#214](https://github.com/naporin0624/electron-texture-bridge/issues/214)
* **renderer:** reject connect on a disposed sender frame source ([5814533](https://github.com/naporin0624/electron-texture-bridge/commit/581453378524dd603239c2670935722577a1b218))
* **renderer:** reject connect on a disposed sender frame source ([c3510fb](https://github.com/naporin0624/electron-texture-bridge/commit/c3510fb5390321696c2d2f4e08bc31b2c156dadf))
* **renderer:** reload the preview outside navigation events and recover from failed loads ([#291](https://github.com/naporin0624/electron-texture-bridge/issues/291)) ([d2666da](https://github.com/naporin0624/electron-texture-bridge/commit/d2666dad7fa262abca8ccc0ddfabdadbe4f74038))
* **renderer:** restart a shared receiver its circuit breaker stopped ([53a32d1](https://github.com/naporin0624/electron-texture-bridge/commit/53a32d1134f9a8abee5da6f8cc5b6ed132b29419))
* **renderer:** settle bookkeeping before emitting to user listeners ([dd5a616](https://github.com/naporin0624/electron-texture-bridge/commit/dd5a616b9f8c5b5f6291445ac5d4d97e2f33a36e))
* **renderer:** settle bookkeeping before user listeners and always hand off the queued frame ([7b74fb7](https://github.com/naporin0624/electron-texture-bridge/commit/7b74fb7058e005f4e294f548ef14591a0b66ba6e))
* **renderer:** size the offscreen window again after creating it ([a9819d3](https://github.com/naporin0624/electron-texture-bridge/commit/a9819d3d2b818ab9e4fbf3372b63af6d22d49b25))
* **renderer:** skip in-flight frames after every setSize in the size correction ([c3f005a](https://github.com/naporin0624/electron-texture-bridge/commit/c3f005aef48d9b3dde89ec024e54369002aa8697)), closes [#189](https://github.com/naporin0624/electron-texture-bridge/issues/189)
* **renderer:** stop sending preview frames while updateSize reloads the page ([761d0bf](https://github.com/naporin0624/electron-texture-bridge/commit/761d0bf22ba169adaa8c99375939026033f03b40))
* **renderer:** stop sending preview frames while updateSize reloads the page ([cdb2007](https://github.com/naporin0624/electron-texture-bridge/commit/cdb20078ecf5defd74b43d619c6e08ca6b468896)), closes [#280](https://github.com/naporin0624/electron-texture-bridge/issues/280)
* **renderer:** throw a descriptive TypeError when bindSharedTextureReceiver gets no registry ([af5558f](https://github.com/naporin0624/electron-texture-bridge/commit/af5558f8d4023bb842e253ab5fda34b6f9475596)), closes [#304](https://github.com/naporin0624/electron-texture-bridge/issues/304)
* **renderer:** tie preview readiness to the page, not the window ([#291](https://github.com/naporin0624/electron-texture-bridge/issues/291)) ([1d57844](https://github.com/naporin0624/electron-texture-bridge/commit/1d578442115fa06d291ee9e5fe31fbe6c9fb18d9))
* **renderer:** tie preview readiness to the page, not the window ([#291](https://github.com/naporin0624/electron-texture-bridge/issues/291)) ([25b84d3](https://github.com/naporin0624/electron-texture-bridge/commit/25b84d3c3414996f28d1f0972aa7e3b09f558d10))


### Performance Improvements

* **renderer:** decide a paint with paint-only reducers, not two full reduces ([#342](https://github.com/naporin0624/electron-texture-bridge/issues/342)) ([b789a1b](https://github.com/naporin0624/electron-texture-bridge/commit/b789a1b937d5b80d17222d4cb1deea90c9250332))
* **renderer:** decide a paint with paint-only reducers, not two full reduces ([#342](https://github.com/naporin0624/electron-texture-bridge/issues/342)) ([06be94f](https://github.com/naporin0624/electron-texture-bridge/commit/06be94f86d38d16f669c8f2c8bda30c689ac7cf0))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @napolab/texture-bridge-core bumped to 0.19.0

## [0.18.1](https://github.com/naporin0624/electron-texture-bridge/compare/renderer-v0.18.0...renderer-v0.18.1) (2026-11-07)


### Miscellaneous Chores

* **renderer:** Synchronize electron-texture-bridge versions


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @napolab/texture-bridge-core bumped to 0.18.1

## [0.18.0](https://github.com/naporin0624/electron-texture-bridge/compare/renderer-v0.17.0...renderer-v0.18.0) (2026-11-04)


### ⚠ BREAKING CHANGES

* **renderer:** TextureBridgeDeps.createSender must return the full TextureSender type; test doubles typed InstanceType<typeof TextureSender> now need setPreview and pollPreview (no-ops suffice).

### Features

* native downscaled preview frames (forwardPreviewFrames) and Syphon texture cache ([8a2c3b3](https://github.com/naporin0624/electron-texture-bridge/commit/8a2c3b332eb5657c1ba2d223374ed3e8cb7e24ad))
* **renderer:** forwardPreviewFrames and consumePreviewFrames ([a5d4de6](https://github.com/naporin0624/electron-texture-bridge/commit/a5d4de6458c973ab737bce4694dc81d1030dadbb))


### Bug Fixes

* **renderer:** poll previews on Windows, validate preview bounds after rounding, fix TSDoc ([30215ea](https://github.com/naporin0624/electron-texture-bridge/commit/30215ea9e3bff3112345d33aae71693889b02adc))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @napolab/texture-bridge-core bumped to 0.18.0

## [0.17.0](https://github.com/naporin0624/electron-texture-bridge/compare/renderer-v0.16.0...renderer-v0.17.0) (2026-11-01)


### ⚠ BREAKING CHANGES

* **renderer:** installSharedTextureReceiver and consumeSharedTexture are removed from @napolab/texture-bridge-renderer/client. Migrate with:

### Features

* **renderer:** fan out one shared-texture receive to many targets with forwardFrames ([7859db6](https://github.com/naporin0624/electron-texture-bridge/commit/7859db6ca5b128fd69f1317de6eda0fa7ee6b05c))
* **renderer:** replace installSharedTextureReceiver with bindSharedTextureReceiver ([67f5224](https://github.com/naporin0624/electron-texture-bridge/commit/67f522423538eb75d9ac40e89d55ef2ae5c6c900))


### Performance Improvements

* fan out one shared-texture receive to many targets (forwardFrames) ([b0f4d99](https://github.com/naporin0624/electron-texture-bridge/commit/b0f4d99a2bc87ca74b48f6fb877f08f8456e39cd))
* **renderer:** add end-to-end latency bench and fan-out before/after report ([20b71b9](https://github.com/naporin0624/electron-texture-bridge/commit/20b71b94c4e513138541cbefae518cee9c33ccb4))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @napolab/texture-bridge-core bumped to 0.17.0

## [0.16.0](https://github.com/naporin0624/electron-texture-bridge/compare/renderer-v0.15.0...renderer-v0.16.0) (2026-11-01)


### Features

* **renderer:** push mode for createSharedTextureReceiver ([df17e14](https://github.com/naporin0624/electron-texture-bridge/commit/df17e14d3c2198607fe8bdb203433fb284ef73b8))


### Bug Fixes

* **renderer:** close receiver handles after importSharedTexture ([7e06dcc](https://github.com/naporin0624/electron-texture-bridge/commit/7e06dccb20429d7ba0c8b2ebeeec38fbd5ace229))
* **renderer:** close receiver handles after importSharedTexture ([6dfd396](https://github.com/naporin0624/electron-texture-bridge/commit/6dfd396be8c3d1151f3e0412a6f0653ae06c2a16))


### Performance Improvements

* non-blocking push receive for shared textures (zero-copy) ([ca13d90](https://github.com/naporin0624/electron-texture-bridge/commit/ca13d90f0a2f945703821c3cacbbb80fca87ea72))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @napolab/texture-bridge-core bumped to 0.16.0

## [0.15.0](https://github.com/naporin0624/electron-texture-bridge/compare/renderer-v0.14.0...renderer-v0.15.0) (2026-08-14)


### Features

* **renderer:** report forwardFrames delivery state via forwardStatus ([89b37e2](https://github.com/naporin0624/electron-texture-bridge/commit/89b37e2fbf08edd05b7ca7096e813b7b737d2fad))
* **renderer:** report forwardFrames delivery state via forwardStatus ([4236e8d](https://github.com/naporin0624/electron-texture-bridge/commit/4236e8df396dfe449f8dc946a1cf80c3ddcfd3cd))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @napolab/texture-bridge-core bumped to 0.15.0

## [0.14.0](https://github.com/naporin0624/electron-texture-bridge/compare/renderer-v0.13.1...renderer-v0.14.0) (2026-08-13)


### ⚠ BREAKING CHANGES

* **renderer:** TextureBridge.dispose() now destroys the offscreen window synchronously instead of close()ing it. Consequences: the render window's close event and the page's beforeunload/unload no longer fire (closed still fires); 'disposed' listeners must not touch bridge.renderWindow.webContents (already destroyed); a leftover external renderWindow.destroy() workaround called after dispose() can throw — remove it, or guard it with isDestroyed(), or call it before dispose().

### Features

* DI seam (createTextureBridgeWith) + synchronous dispose + package docs ([cca64cd](https://github.com/naporin0624/electron-texture-bridge/commit/cca64cdb12ececea59e31a7059de7853fcffef84))
* forwardSharedTexture / forwardFrames zero-copy monitors + Multi-Receiver Grid example ([7696926](https://github.com/naporin0624/electron-texture-bridge/commit/769692637d16a4b5867b876529c22d08a4f7ffd9))
* make silent paint drops observable (frameDropped) + guard ESM __dirname shim ([06677e1](https://github.com/naporin0624/electron-texture-bridge/commit/06677e1cf5a2ce495aea7543218ff66f4a9c16e3))
* **renderer:** add OSR scale policy resolvers for Electron 41+ deviceScaleFactor ([557a35f](https://github.com/naporin0624/electron-texture-bridge/commit/557a35f6f6328223fd15bfb008c3f7b08432732b))
* **renderer:** apply OSR scale policy to window sizing and resize ([a9d44db](https://github.com/naporin0624/electron-texture-bridge/commit/a9d44dbf0700a7126967edd38c59403f376c7863))
* **renderer:** emit frameDropped event for silently dropped paint frames ([9e74900](https://github.com/naporin0624/electron-texture-bridge/commit/9e74900f23f2dfe1226384742bbc6d8ab5691e19))
* **renderer:** expose createTextureBridgeWith dependency-injection seam ([770d223](https://github.com/naporin0624/electron-texture-bridge/commit/770d22317593426bc3932799e35ed7dcce94fbf0))
* **renderer:** expose droppedReason and harden frameDropped test coverage ([7187bb3](https://github.com/naporin0624/electron-texture-bridge/commit/7187bb321ceae0358bf7dc6232f4f19de73e4ace))
* **renderer:** pin offscreen.deviceScaleFactor=1 under unit-scale policy ([2ca1c92](https://github.com/naporin0624/electron-texture-bridge/commit/2ca1c922bcc80385603d3fecf7a8232890ae432f))
* **renderer:** re-export TextureSendError and document the new throw contract ([275124a](https://github.com/naporin0624/electron-texture-bridge/commit/275124a635aa1378bd9ed635df372b3afe32dfbf))
* **renderer:** TextureBridge.forwardFrames zero-copy monitor driver ([66c9d13](https://github.com/naporin0624/electron-texture-bridge/commit/66c9d13caa7797d65063ed09ddf88d255d382dbf))
* version-aware OSR scale policy (pin deviceScaleFactor on Electron 41+) ([04dfe8a](https://github.com/naporin0624/electron-texture-bridge/commit/04dfe8aec88c619040fa7c1efeac30398a9559b2))


### Bug Fixes

* **core:** harden electron-free guard, preserve error cause, dedupe deliver ([8f924cf](https://github.com/naporin0624/electron-texture-bridge/commit/8f924cf5b35c11a014d1ff05903281fdfc39f575))
* harden forwardFrames/forwardSharedTexture and the multiviewer example (code-review max findings) ([4880ea0](https://github.com/naporin0624/electron-texture-bridge/commit/4880ea03412f654eac8eb50cb02305d1aa6216bf))
* **renderer:** destroy the offscreen window synchronously in dispose() ([9403e2a](https://github.com/naporin0624/electron-texture-bridge/commit/9403e2a67bc56d08ccb645baacde46071ff2d8ef))
* **renderer:** guard forwardFrames against post-dispose registration and dead targets ([4440eed](https://github.com/naporin0624/electron-texture-bridge/commit/4440eed0d436ccabd165619e517d025d73d4067f))
* **renderer:** harden frameDropped edge cases from final review ([12cca63](https://github.com/naporin0624/electron-texture-bridge/commit/12cca63e8d21b124ee3406f391905eb8e77d8902))
* **renderer:** keep preview sendFrame best-effort and cover PreviewManager ([3f4fb50](https://github.com/naporin0624/electron-texture-bridge/commit/3f4fb5024aa4c4943d464858206ed1e707c56b23))
* **renderer:** make frame forwards independent of the native send path ([d0c7186](https://github.com/naporin0624/electron-texture-bridge/commit/d0c7186322cf2fe3d2285f87a179b1b7d862f586))
* **renderer:** surface dispose() teardown semantics in release notes ([e6fc292](https://github.com/naporin0624/electron-texture-bridge/commit/e6fc292afe05648fe7f2534a807fba01203cfb8e))
* **renderer:** unhook destroyed listeners on dispose and reject destroyed targets ([17e5fb4](https://github.com/naporin0624/electron-texture-bridge/commit/17e5fb42eaff74ed53175fccda2288de65ffbc7c))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @napolab/texture-bridge-core bumped to 0.14.0

## [0.13.1](https://github.com/naporin0624/electron-texture-bridge/compare/renderer-v0.13.0...renderer-v0.13.1) (2026-06-15)


### Bug Fixes

* **renderer:** ESM __dirname shim + docs feedback (EN/JA) ([8c06ba6](https://github.com/naporin0624/electron-texture-bridge/commit/8c06ba6095aae756ac165605139ab276bef20197))
* **renderer:** inject __dirname shim into ESM build for preview assets ([df76799](https://github.com/naporin0624/electron-texture-bridge/commit/df7679996b1a72d06d19f7ca9cb2124145872a22))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @napolab/texture-bridge-core bumped to 0.13.1

## [0.13.0](https://github.com/naporin0624/electron-texture-bridge/compare/renderer-v0.12.0...renderer-v0.13.0) (2026-05-22)


### Features

* **renderer:** pixelExact option for DPR-independent framebuffer ([8ba39af](https://github.com/naporin0624/electron-texture-bridge/commit/8ba39afe01b4c7febba941afe73070cb9eff4822))
* **renderer:** pixelExact option for DPR-independent framebuffer ([ee1a314](https://github.com/naporin0624/electron-texture-bridge/commit/ee1a3147852173d8f6405addfea0d1715b87e418))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @napolab/texture-bridge-core bumped to 0.13.0

## [0.12.0](https://github.com/naporin0624/electron-texture-bridge/compare/renderer-v0.11.0...renderer-v0.12.0) (2026-04-29)


### Features

* **example:** add Flip Y checkbox + bridge.setFlipY live toggle ([7bc47ab](https://github.com/naporin0624/electron-texture-bridge/commit/7bc47ab36818b9d88fe316df81844f4a4352249c))
* **receiver:** make macOS Y-flip opt-out via flipY option ([5ac4e2b](https://github.com/naporin0624/electron-texture-bridge/commit/5ac4e2b74784a80488da7a2f3dd428081d2f1e5a))
* **receiver:** make macOS Y-flip opt-out via flipY option ([1849229](https://github.com/naporin0624/electron-texture-bridge/commit/1849229d65c6290ff6ebb1965ec337966ea22c8e))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @napolab/texture-bridge-core bumped to 0.12.0

## [0.11.0](https://github.com/naporin0624/electron-texture-bridge/compare/renderer-v0.10.0...renderer-v0.11.0) (2026-04-28)


### Features

* **renderer:** add includeAlpha option to forward alpha into shared texture ([a675d53](https://github.com/naporin0624/electron-texture-bridge/commit/a675d53b3ed60560704ee3c240029a879b6f30eb))
* **renderer:** add transparent mode to forward alpha into shared texture ([c7f98fe](https://github.com/naporin0624/electron-texture-bridge/commit/c7f98fe399a48997de078b767d3917aa483ff488))


### Bug Fixes

* **renderer:** defer imported.release() to avoid renderer tracker race ([a955fea](https://github.com/naporin0624/electron-texture-bridge/commit/a955feaa7bd82d8a534584b3a1dc7395db8c78f8))
* **renderer:** defer imported.release() to avoid renderer tracker race ([7242ec9](https://github.com/naporin0624/electron-texture-bridge/commit/7242ec965e13c12a2bcf0bb5040d1c98293dad8d))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @napolab/texture-bridge-core bumped to 0.11.0

## [0.10.0](https://github.com/naporin0624/electron-texture-bridge/compare/renderer-v0.9.0...renderer-v0.10.0) (2026-04-21)


### Features

* add zero-copy GPU shared-texture receiver (Windows) ([2d1ad79](https://github.com/naporin0624/electron-texture-bridge/commit/2d1ad79d6ebdfadde48b740b9565d3903d8e8f3c))
* add zero-copy GPU shared-texture receiver (Windows) ([7909b5f](https://github.com/naporin0624/electron-texture-bridge/commit/7909b5f11f5a7de410a0c404886f8cb2af791853))


### Bug Fixes

* **consumer:** release handler closure on dispose to avoid GC retention ([8a65eeb](https://github.com/naporin0624/electron-texture-bridge/commit/8a65eeb4f24834f03a79b57740e45fa4c7ee88bc))
* **renderer:** address shared-texture-receiver review feedback ([8546105](https://github.com/naporin0624/electron-texture-bridge/commit/854610580529eb8be412b72148eed606d548e59c))
* **renderer:** close native handle leaks + harden consumer/dispatcher/bridge ([1b7b7ec](https://github.com/naporin0624/electron-texture-bridge/commit/1b7b7ecc195a137b074eaa5e337307c0be026407))
* **renderer:** count _send() errors toward circuit breaker ([82ad3c4](https://github.com/naporin0624/electron-texture-bridge/commit/82ad3c4080b514b1612df96d2bc685d7ad986a9c))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @napolab/texture-bridge-core bumped to 0.10.0

## [0.9.0](https://github.com/naporin0624/electron-texture-bridge/compare/renderer-v0.8.2...renderer-v0.9.0) (2026-04-17)


### ⚠ BREAKING CHANGES

* The native `TextureReceiver.startListening(callback)` API is removed. Frame reception now always goes through JS-driven `setInterval` polling via `receiveFrame()`, matching the semantics the macOS path already used.

### Features

* unify receiver to JS-driven polling, remove startListening ([4daa304](https://github.com/naporin0624/electron-texture-bridge/commit/4daa304231ca6b8b1358a547839f6392a605e911))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @napolab/texture-bridge-core bumped to 0.9.0

## [0.8.2](https://github.com/naporin0624/electron-texture-bridge/compare/renderer-v0.8.1...renderer-v0.8.2) (2026-04-17)


### Miscellaneous Chores

* **renderer:** Synchronize electron-texture-bridge versions


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @napolab/texture-bridge-core bumped to 0.8.2

## [0.8.1](https://github.com/naporin0624/electron-texture-bridge/compare/renderer-v0.8.0...renderer-v0.8.1) (2026-04-17)


### Miscellaneous Chores

* **renderer:** Synchronize electron-texture-bridge versions


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @napolab/texture-bridge-core bumped to 0.8.1

## [0.8.0](https://github.com/naporin0624/electron-texture-bridge/compare/renderer-v0.7.1...renderer-v0.8.0) (2026-04-02)


### Miscellaneous Chores

* **renderer:** Synchronize electron-texture-bridge versions


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @napolab/texture-bridge-core bumped to 0.8.0

## [0.7.1](https://github.com/naporin0624/electron-texture-bridge/compare/renderer-v0.7.0...renderer-v0.7.1) (2026-04-02)


### Miscellaneous Chores

* **renderer:** Synchronize electron-texture-bridge versions


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @napolab/texture-bridge-core bumped to 0.7.1

## [0.7.0](https://github.com/naporin0624/electron-texture-bridge/compare/renderer-v0.6.6...renderer-v0.7.0) (2026-03-29)


### Features

* **spout:** event-driven receiver via native thread ([aa24f9e](https://github.com/naporin0624/electron-texture-bridge/commit/aa24f9ea3f638f8f91998c4b6472b8c5f6d17ee8))
* **spout:** event-driven receiver via native thread + ThreadsafeFunction ([70fbe9e](https://github.com/naporin0624/electron-texture-bridge/commit/70fbe9e775ce9b13e85ab9b879f112227b3882cb))
* **syphon:** event-driven receiver via native listener thread ([be34204](https://github.com/naporin0624/electron-texture-bridge/commit/be34204add6467df914c05a10b7fb0996d894171))
* **syphon:** event-driven receiver via native listener thread ([358fb41](https://github.com/naporin0624/electron-texture-bridge/commit/358fb41dcdc3615d6f92af96172c34ff2409e86d))


### Bug Fixes

* **ci:** use stub module for native package in vitest ([86eccfa](https://github.com/naporin0624/electron-texture-bridge/commit/86eccfacdf568940650eec9b350d2cb581fe89c6))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @napolab/texture-bridge-core bumped to 0.7.0

## [0.6.6](https://github.com/naporin0624/electron-texture-bridge/compare/renderer-v0.6.5...renderer-v0.6.6) (2026-03-29)


### Miscellaneous Chores

* **renderer:** Synchronize electron-texture-bridge versions


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @napolab/texture-bridge-core bumped to 0.6.6

## [0.6.5](https://github.com/naporin0624/electron-texture-bridge/compare/renderer-v0.6.4...renderer-v0.6.5) (2026-03-20)


### Miscellaneous Chores

* **renderer:** Synchronize electron-texture-bridge versions


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @napolab/texture-bridge-core bumped to 0.6.5

## [0.6.4](https://github.com/naporin0624/electron-texture-bridge/compare/renderer-v0.6.3...renderer-v0.6.4) (2026-03-20)


### Miscellaneous Chores

* **renderer:** Synchronize electron-texture-bridge versions


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @napolab/texture-bridge-core bumped to 0.6.4

## [0.6.3](https://github.com/naporin0624/electron-texture-bridge/compare/renderer-v0.6.2...renderer-v0.6.3) (2026-03-20)


### Miscellaneous Chores

* **renderer:** Synchronize electron-texture-bridge versions


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @napolab/texture-bridge-core bumped to 0.6.3

## [0.6.2](https://github.com/naporin0624/electron-texture-bridge/compare/renderer-v0.6.1...renderer-v0.6.2) (2026-03-20)


### Miscellaneous Chores

* **renderer:** Synchronize electron-texture-bridge versions


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @napolab/texture-bridge-core bumped to 0.6.2

## [0.6.1](https://github.com/naporin0624/electron-texture-bridge/compare/renderer-v0.6.0...renderer-v0.6.1) (2026-03-20)


### Bug Fixes

* **spout:** fix receiver never delivering frames on Windows ([a595b43](https://github.com/naporin0624/electron-texture-bridge/commit/a595b437bd654d4eb4a27894cf1629d8bf8f7012))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @napolab/texture-bridge-core bumped to 0.6.1

## [0.6.0](https://github.com/naporin0624/electron-texture-bridge/compare/renderer-v0.5.1...renderer-v0.6.0) (2026-03-18)


### Features

* explicit native disposal with Symbol.dispose support ([#18](https://github.com/naporin0624/electron-texture-bridge/issues/18)) ([e65509e](https://github.com/naporin0624/electron-texture-bridge/commit/e65509eb4b12175c6f4416d3f983f2cbf506ecc4))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @napolab/texture-bridge-core bumped to 0.6.0

## [0.5.1](https://github.com/naporin0624/electron-texture-bridge/compare/renderer-v0.5.0...renderer-v0.5.1) (2026-03-18)


### Miscellaneous Chores

* **renderer:** Synchronize electron-texture-bridge versions


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @napolab/texture-bridge-core bumped to 0.5.1

## [0.5.0](https://github.com/naporin0624/electron-texture-bridge/compare/renderer-v0.4.1...renderer-v0.5.0) (2026-03-18)


### Features

* add TextureReceiver and listSenders API for Syphon/Spout ([#13](https://github.com/naporin0624/electron-texture-bridge/issues/13)) ([9bbfb54](https://github.com/naporin0624/electron-texture-bridge/commit/9bbfb54dd2b89f7fd621a45f4cd57ddbfb44c4e6))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @napolab/texture-bridge-core bumped to 0.5.0

## [0.4.1](https://github.com/naporin0624/electron-texture-bridge/compare/renderer-v0.4.0...renderer-v0.4.1) (2026-02-14)


### Bug Fixes

* guard against undefined textureInfo in paint event ([#10](https://github.com/naporin0624/electron-texture-bridge/issues/10)) ([f9f20e4](https://github.com/naporin0624/electron-texture-bridge/commit/f9f20e49efb1857c42a895c52ccd2a6d8bc2c49e))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @napolab/texture-bridge-core bumped to 0.4.1

## [0.4.0](https://github.com/naporin0624/electron-texture-bridge/compare/renderer-v0.3.5...renderer-v0.4.0) (2026-02-14)


### Features

* add renderer package with high-level createTextureBridge API ([8d44863](https://github.com/naporin0624/electron-texture-bridge/commit/8d44863610d74ace40d9b0568674ca326702be6e))
* migrate to @napolab/texture-bridge package scope ([2f5d3e4](https://github.com/naporin0624/electron-texture-bridge/commit/2f5d3e4c6a6af61a00ae05dc05e25cdc45ff116a))


### Bug Fixes

* add repository field for npm provenance verification ([32da705](https://github.com/naporin0624/electron-texture-bridge/commit/32da705c2d22796c3db80b8284b083c44279eb88))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @napolab/texture-bridge-core bumped to 0.4.0

## [0.3.5](https://github.com/naporin0624/electron-texture-bridge/compare/renderer-v0.3.4...renderer-v0.3.5) (2026-02-14)


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @napolab/texture-bridge-core bumped to 0.3.5

## [0.3.4](https://github.com/naporin0624/electron-texture-bridge/compare/renderer-v0.3.3...renderer-v0.3.4) (2026-02-12)


### Bug Fixes

* add repository field for npm provenance verification ([32da705](https://github.com/naporin0624/electron-texture-bridge/commit/32da705c2d22796c3db80b8284b083c44279eb88))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @napolab/texture-bridge-core bumped to 0.3.4

## [0.3.3](https://github.com/naporin0624/electron-texture-bridge/compare/renderer-v0.3.2...renderer-v0.3.3) (2026-02-12)


### Miscellaneous Chores

* **renderer:** Synchronize electron-texture-bridge versions


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @napolab/texture-bridge-core bumped to 0.3.3

## [0.3.2](https://github.com/naporin0624/electron-texture-bridge/compare/renderer-v0.3.1...renderer-v0.3.2) (2026-02-11)


### Miscellaneous Chores

* **renderer:** Synchronize electron-texture-bridge versions


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @napolab/texture-bridge-core bumped to 0.3.2

## [0.3.1](https://github.com/naporin0624/electron-texture-bridge/compare/renderer-v0.3.0...renderer-v0.3.1) (2026-02-10)


### Miscellaneous Chores

* **renderer:** Synchronize electron-texture-bridge versions


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @napolab/texture-bridge-core bumped to 0.3.1

## [0.3.0](https://github.com/naporin0624/electron-texture-bridge/compare/renderer-v0.2.0...renderer-v0.3.0) (2026-02-10)


### Features

* migrate to @napolab/texture-bridge package scope ([2f5d3e4](https://github.com/naporin0624/electron-texture-bridge/commit/2f5d3e4c6a6af61a00ae05dc05e25cdc45ff116a))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @napolab/texture-bridge-core bumped to 0.3.0

## [0.2.0](https://github.com/naporin0624/electron-texture-bridge/compare/renderer-v0.1.0...renderer-v0.2.0) (2026-02-10)


### Features

* add renderer package with high-level createTextureBridge API ([8d44863](https://github.com/naporin0624/electron-texture-bridge/commit/8d44863610d74ace40d9b0568674ca326702be6e))


### Dependencies

* The following workspace dependencies were updated
  * dependencies
    * @napolab/texture-bridge-core bumped to 0.2.0

package com.velora.player

import android.Manifest
import android.app.Activity
import android.app.RecoverableSecurityException
import android.content.ComponentName
import android.content.ClipData
import android.content.ContentValues
import android.content.Intent
import android.content.pm.PackageManager
import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.provider.MediaStore
import android.provider.Settings
import android.util.Base64
import android.webkit.JavascriptInterface
import android.webkit.WebResourceRequest
import android.webkit.WebView
import android.webkit.WebViewClient
import androidx.activity.ComponentActivity
import androidx.activity.result.IntentSenderRequest
import androidx.activity.result.contract.ActivityResultContracts
import androidx.core.content.ContextCompat
import androidx.lifecycle.lifecycleScope
import androidx.media3.common.MediaItem
import androidx.media3.common.MediaMetadata
import androidx.media3.common.PlaybackParameters
import androidx.media3.common.Player
import androidx.media3.session.MediaController
import androidx.media3.session.SessionToken
import androidx.webkit.WebViewAssetLoader
import com.google.common.util.concurrent.ListenableFuture
import com.velora.player.audio.AudioRepository
import com.velora.player.audio.AudioTrack
import com.velora.player.audio.VeloraDatabase
import com.velora.player.playback.VeloraPlaybackService
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.flow.collectLatest
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import org.json.JSONArray
import org.json.JSONObject
import java.io.ByteArrayOutputStream
import java.io.File

class MainActivity : ComponentActivity() {
    private lateinit var repository: AudioRepository
    private lateinit var database: VeloraDatabase
    private lateinit var webView: WebView
    private var controllerFuture: ListenableFuture<MediaController>? = null
    private var controller: MediaController? = null
    private var activeTracks: List<AudioTrack> = emptyList()
    private var trashTracks: List<AudioTrack> = emptyList()
    private var pendingPlayUri: String? = null
    private var pageReady = false
    private var artworkDirty = true
    private var pendingOperation: PendingMediaOperation? = null
    private var speed = 1f
    private var pitch = 1f
    private var repeatOne = false
    private var muted = false
    private var savedVolume = 1f
    private var artworkData: String? = null
    private var scanJob: Job? = null
    private var duplicateScanJob: Job? = null
    private var lastSuccessfulScanAt = 0L
    private var lastLibrarySnapshot: List<AudioTrack>? = null
    private var playRequestGeneration = 0L
    private var libraryPushGeneration = 0L
    private var trashPushGeneration = 0L
    private val uiHandler = Handler(Looper.getMainLooper())

    private sealed interface PendingMediaOperation {
        data class Delete(val uri: String) : PendingMediaOperation
        data class DeleteMany(val uris: List<String>) : PendingMediaOperation
        data class Rename(val uri: String, val title: String) : PendingMediaOperation
    }

    private val permissionLauncher = registerForActivityResult(
        ActivityResultContracts.RequestMultiplePermissions()
    ) { results ->
        val granted = hasAudioPermission()
        if (granted) scanLibrary(force = true) else notifyWeb("لم يُمنح إذن الصوتيات. افتح إعدادات التطبيق واسمح بالوصول إلى الموسيقى والصوت.")
        refreshNativeState()
    }

    private val mediaWriteLauncher = registerForActivityResult(
        ActivityResultContracts.StartIntentSenderForResult()
    ) { result ->
        val operation = pendingOperation
        pendingOperation = null
        if (result.resultCode != Activity.RESULT_OK || operation == null) {
            notifyWeb("لم تتم الموافقة على تعديل الملف.")
            return@registerForActivityResult
        }
        when (operation) {
            is PendingMediaOperation.Delete -> lifecycleScope.launch {
                withContext(Dispatchers.Main) { detachFromPlaybackQueue(operation.uri) }
                withContext(Dispatchers.IO) { repository.removeDatabaseRecord(operation.uri) }
                withContext(Dispatchers.Main) {
                    notifyWeb("تم حذف الملف الأصلي من الهاتف بعد موافقة Android.")
                    refreshNativeState()
                }
            }
            is PendingMediaOperation.DeleteMany -> lifecycleScope.launch {
                withContext(Dispatchers.Main) { operation.uris.forEach { detachFromPlaybackQueue(it) } }
                withContext(Dispatchers.IO) { repository.removeDatabaseRecords(operation.uris) }
                withContext(Dispatchers.Main) {
                    notifyWeb("تم حذف ${operation.uris.size} ملفاً من الهاتف بعد موافقة Android.")
                    refreshNativeState()
                }
            }
            is PendingMediaOperation.Rename -> performRename(operation.uri, operation.title)
        }
    }

    private val artworkLauncher = registerForActivityResult(ActivityResultContracts.GetContent()) { uri ->
        if (uri != null) lifecycleScope.launch(Dispatchers.IO) {
            val encoded = encodeArtwork(uri)
            val saved = encoded?.let { value ->
                runCatching {
                    val bytes = Base64.decode(value.substringAfter(','), Base64.NO_WRAP)
                    File(filesDir, "velora-cover.jpg").writeBytes(bytes)
                    true
                }.getOrDefault(false)
            } ?: false
            withContext(Dispatchers.Main) {
                if (saved && encoded != null) {
                    artworkData = encoded
                    artworkDirty = true
                    pushPlayerState()
                    notifyWeb("تم حفظ صورة غلاف المشغل محلياً.")
                } else notifyWeb("تعذر قراءة الصورة المختارة أو حفظها.")
            }
        }
    }

    private val preferences by lazy { getSharedPreferences(PREFS, MODE_PRIVATE) }

    private val playerTicker = object : Runnable {
        override fun run() {
            // The Media3 listener already reports pause/seek/transition changes.
            // Poll the WebView only while audio is actively advancing.
            val playing = controller?.isPlaying == true
            if (pageReady && playing) pushPlayerState()
            uiHandler.postDelayed(this, if (playing) 1_000L else 3_000L)
        }
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        window.statusBarColor = android.graphics.Color.rgb(3, 4, 7)
        window.navigationBarColor = android.graphics.Color.rgb(3, 4, 7)

        database = VeloraDatabase.get(this)
        repository = AudioRepository(this, database.audioDao())
        speed = preferences.getFloat(KEY_SPEED, 1f).coerceIn(0.65f, 2f)
        pitch = preferences.getFloat(KEY_PITCH, 1f).coerceIn(0.75f, 1.25f)
        repeatOne = preferences.getBoolean(KEY_REPEAT, false)
        artworkData = null

        setupWebView()
        lifecycleScope.launch(Dispatchers.IO) {
            val coverFile = File(filesDir, "velora-cover.jpg")
            val savedCover = runCatching {
                if (coverFile.isFile && coverFile.length() in 1..2_000_000L) {
                    "data:image/jpeg;base64," + Base64.encodeToString(coverFile.readBytes(), Base64.NO_WRAP)
                } else null
            }.getOrNull()
            withContext(Dispatchers.Main) {
                artworkData = savedCover
                artworkDirty = true
                pushPlayerState()
            }
        }
        connectPlaybackController()
        observeLibrary()
        uiHandler.post(playerTicker)
        requestInitialPermissionOnce()
    }

    private fun setupWebView() {
        val assetLoader = WebViewAssetLoader.Builder()
            .addPathHandler("/assets/", WebViewAssetLoader.AssetsPathHandler(this))
            .build()

        webView = WebView(this).apply {
            settings.javaScriptEnabled = true
            settings.domStorageEnabled = false
            settings.blockNetworkLoads = true
            settings.allowFileAccess = false
            settings.allowContentAccess = false
            settings.allowFileAccessFromFileURLs = false
            settings.allowUniversalAccessFromFileURLs = false
            settings.javaScriptCanOpenWindowsAutomatically = false
            settings.setSupportMultipleWindows(false)
            addJavascriptInterface(VeloraBridge(), "Velora")
            webViewClient = object : WebViewClient() {
                override fun shouldInterceptRequest(view: WebView, request: WebResourceRequest) =
                    assetLoader.shouldInterceptRequest(request.url)

                override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest): Boolean {
                    return request.url.scheme != "https" || request.url.host != "appassets.androidplatform.net"
                }

                override fun onPageFinished(view: WebView, url: String) {
                    pageReady = true
                    artworkDirty = true
                    pushLibrary()
                    pushTrash()
                    pushPlayerState()
                    pushPermissionState()
                }
            }
            setBackgroundColor(android.graphics.Color.rgb(3, 4, 7))
            isVerticalScrollBarEnabled = false
            isHorizontalScrollBarEnabled = false
        }
        setContentView(webView)
        webView.loadUrl("https://appassets.androidplatform.net/assets/index.html")
    }

    private fun connectPlaybackController() {
        val token = SessionToken(this, ComponentName(this, VeloraPlaybackService::class.java))
        controllerFuture = MediaController.Builder(this, token).buildAsync().also { future ->
            future.addListener({
                runCatching { future.get() }.onSuccess { mediaController ->
                    controller = mediaController
                    mediaController.repeatMode = if (repeatOne) Player.REPEAT_MODE_ONE else Player.REPEAT_MODE_OFF
                    applyPlaybackParameters()
                    mediaController.addListener(object : Player.Listener {
                        override fun onMediaItemTransition(mediaItem: MediaItem?, reason: Int) {
                            val uri = mediaItem?.mediaId ?: return
                            preferences.edit().putString(KEY_LAST_TRACK, uri).apply()
                            pushPlayerState()
                        }

                        override fun onIsPlayingChanged(isPlaying: Boolean) = pushPlayerState()
                        override fun onPlaybackStateChanged(playbackState: Int) = pushPlayerState()
                    })
                    // Do not pre-build hundreds of MediaItems on app startup.
                    // The last-track button carries the saved URI; its playlist is
                    // built only when the user actually resumes or selects a track.
                    pendingPlayUri?.let { uri ->
                        if (activeTracks.isNotEmpty()) {
                            pendingPlayUri = null
                            playTrack(uri, "[]")
                        }
                    }
                    pushPlayerState()
                }.onFailure { notifyWeb("تعذر تهيئة محرك الصوت: ${it.localizedMessage ?: "خطأ غير معروف"}") }
            }, ContextCompat.getMainExecutor(this))
        }
    }

    private fun observeLibrary() {
        lifecycleScope.launch {
            repository.active.collectLatest { databaseItems ->
                // Positions are held in a separate Room table. This Flow is now emitted
                // only for real library changes, not every one-second playback checkpoint.
                val items = repository.attachSavedPositions(databaseItems)
                activeTracks = items
                val contentSnapshot = items.map { it.copy(lastPositionMs = 0L) }
                if (contentSnapshot != lastLibrarySnapshot) {
                    lastLibrarySnapshot = contentSnapshot
                    pushLibrary()
                    pushPlayerState()
                }
                // A click may arrive before Media3 finishes connecting or before
                // the first Room snapshot is available. Start it when both exist.
                val pendingUri = pendingPlayUri
                if (pendingUri != null && controller != null && items.any { it.uri == pendingUri }) {
                    pendingPlayUri = null
                    playTrack(pendingUri, "[]")
                }
            }
        }
        lifecycleScope.launch {
            repository.trash.collectLatest { items ->
                trashTracks = items
                pushTrash()
            }
        }
    }

    private fun requestInitialPermissionOnce() {
        if (hasAudioPermission()) {
            scanLibrary()
            return
        }
        val alreadyAsked = getSharedPreferences(PERMISSIONS_PREFS, MODE_PRIVATE)
            .getBoolean(KEY_ASKED_AUDIO_ONCE, false)
        if (!alreadyAsked) {
            getSharedPreferences(PERMISSIONS_PREFS, MODE_PRIVATE).edit()
                .putBoolean(KEY_ASKED_AUDIO_ONCE, true).apply()
            val requested = buildList {
                add(audioPermissionName())
                if (Build.VERSION.SDK_INT <= 28) add(Manifest.permission.WRITE_EXTERNAL_STORAGE)
            }
            permissionLauncher.launch(requested.toTypedArray())
        } else {
            pushPermissionState()
        }
    }

    private fun audioPermissionName(): String = if (Build.VERSION.SDK_INT >= 33) {
        Manifest.permission.READ_MEDIA_AUDIO
    } else {
        Manifest.permission.READ_EXTERNAL_STORAGE
    }

    private fun hasAudioPermission(): Boolean =
        ContextCompat.checkSelfPermission(this, audioPermissionName()) == PackageManager.PERMISSION_GRANTED

    private fun scanLibrary(force: Boolean = false) {
        if (!hasAudioPermission()) {
            pushPermissionState()
            return
        }
        if (scanJob?.isActive == true) return
        val now = System.currentTimeMillis()
        val savedScanAt = preferences.getLong(KEY_LAST_LIBRARY_SCAN, 0L)
        val lastScanAt = maxOf(lastSuccessfulScanAt, savedScanAt)
        val scanAge = now - lastScanAt
        if (!force && lastScanAt > 0L && scanAge in 0 until RESCAN_INTERVAL_MS) return
        scanJob = lifecycleScope.launch(Dispatchers.IO) {
            runCatching { repository.scanDevice() }
                .onSuccess { count -> withContext(Dispatchers.Main) {
                    lastSuccessfulScanAt = System.currentTimeMillis()
                    preferences.edit().putLong(KEY_LAST_LIBRARY_SCAN, lastSuccessfulScanAt).apply()
                    notifyWeb("اكتمل فحص الصوتيات: $count ملف.")
                    pushPermissionState()
                } }
                .onFailure { error -> withContext(Dispatchers.Main) { notifyWeb("تعذر فحص مكتبة الصوت: ${error.localizedMessage ?: "خطأ غير معروف"}") } }
        }
    }

    override fun onResume() {
        super.onResume()
        if (::repository.isInitialized && hasAudioPermission()) scanLibrary(force = false)
        pushPermissionState()
        pushPlayerState()
    }

    private fun refreshMetadataDates() = lifecycleScope.launch(Dispatchers.IO) {
        runCatching { repository.fillMissingMetadataDates() }
            .onSuccess { withContext(Dispatchers.Main) { pushLibrary(); notifyWeb("اكتمل فحص تواريخ الملفات الداخلية.") } }
            .onFailure { withContext(Dispatchers.Main) { notifyWeb("تعذر قراءة بعض بيانات التاريخ.") } }
    }

    private fun playTrack(uri: String, orderedQueueJson: String) {
        if (controller == null || activeTracks.isEmpty()) {
            pendingPlayUri = uri
            return
        }
        val requestId = ++playRequestGeneration
        val requestedOrder = runCatching {
            val array = JSONArray(orderedQueueJson)
            (0 until array.length()).map { array.getString(it) }
        }.getOrDefault(emptyList())
        val sourceTracks = activeTracks.toList()

        // Building a playlist with hundreds of MediaItems on the Activity main
        // thread blocked back/menu taps. Prepare the data off the UI thread.
        lifecycleScope.launch {
            val prepared = withContext(Dispatchers.Default) {
                val byUri = sourceTracks.associateBy { it.uri }
                val ordered = requestedOrder.mapNotNull { byUri[it] }.distinctBy { it.uri }
                    .ifEmpty { sourceTracks }
                val queue = if (ordered.any { it.uri == uri }) ordered else listOfNotNull(byUri[uri]) + ordered
                if (queue.isEmpty()) return@withContext null
                val index = queue.indexOfFirst { it.uri == uri }
                if (index < 0) return@withContext null
                val mediaItems = queue.map { track ->
                    val metadata = MediaMetadata.Builder()
                        .setTitle(track.title)
                        .setArtist("Velora Player")
                        .setIsBrowsable(false)
                        .setIsPlayable(true)
                        .build()
                    MediaItem.Builder()
                        .setMediaId(track.uri)
                        .setUri(Uri.parse(track.uri))
                        .setMediaMetadata(metadata)
                        .build()
                }
                Triple(queue, index, mediaItems)
            } ?: return@launch

            val queue = prepared.first
            val index = prepared.second
            val mediaItems = prepared.third
            val selected = queue[index]
            val savedPosition = withContext(Dispatchers.IO) { runCatching { repository.positionFor(uri) }.getOrDefault(0L) }
            if (requestId != playRequestGeneration) return@launch
            val player = controller ?: return@launch
            val duration = selected.durationMs
            val safePosition = if (duration > 0L) {
                savedPosition.coerceAtMost((duration - 1L).coerceAtLeast(0L))
            } else savedPosition
            player.setMediaItems(mediaItems, index, safePosition)
            player.repeatMode = if (repeatOne) Player.REPEAT_MODE_ONE else Player.REPEAT_MODE_OFF
            player.prepare()
            player.play()
            preferences.edit().putString(KEY_LAST_TRACK, selected.uri).apply()
            pushPlayerState()
        }
    }

    private fun applyPlaybackParameters() {
        controller?.playbackParameters = PlaybackParameters(speed, pitch)
    }

    private fun setSpeed(value: Float) {
        speed = value.coerceIn(0.65f, 2f)
        preferences.edit().putFloat(KEY_SPEED, speed).apply()
        applyPlaybackParameters()
        pushPlayerState()
    }

    private fun setPitch(value: Float) {
        pitch = value.coerceIn(0.75f, 1.25f)
        preferences.edit().putFloat(KEY_PITCH, pitch).apply()
        applyPlaybackParameters()
        pushPlayerState()
    }

    private fun setRepeat(enabled: Boolean) {
        repeatOne = enabled
        preferences.edit().putBoolean(KEY_REPEAT, enabled).apply()
        controller?.repeatMode = if (enabled) Player.REPEAT_MODE_ONE else Player.REPEAT_MODE_OFF
        pushPlayerState()
    }

    private fun toggleMute() {
        val player = controller ?: return
        val nextVolume = if (muted) savedVolume.coerceIn(0f, 1f) else 0f
        if (!muted) savedVolume = player.volume.coerceIn(0f, 1f).takeIf { it > 0f } ?: 1f
        player.volume = nextVolume
        muted = !muted
        runCatching {
            startService(Intent(this, VeloraPlaybackService::class.java)
                .setAction(VeloraPlaybackService.ACTION_SET_VOLUME)
                .putExtra(VeloraPlaybackService.EXTRA_VOLUME, nextVolume))
        }
        pushPlayerState()
    }

    private fun setSkipSeconds(value: Int) {
        preferences.edit().putInt(KEY_SKIP_SECONDS, value.coerceIn(1, 86_400)).apply()
        pushPlayerState()
    }

    private fun setSleepTimer(minutes: Int) {
        val safe = minutes.coerceIn(0, 24 * 60)
        val intent = Intent(this, VeloraPlaybackService::class.java).apply {
            action = if (safe == 0) VeloraPlaybackService.ACTION_CANCEL_SLEEP else VeloraPlaybackService.ACTION_SET_SLEEP
            putExtra(VeloraPlaybackService.EXTRA_MINUTES, safe)
        }
        runCatching { startService(intent) }.onFailure { notifyWeb("تعذر تشغيل مؤقت النوم.") }
        pushPlayerState()
    }

    private fun toggleFavorite(uri: String) = lifecycleScope.launch(Dispatchers.IO) {
        val state = repository.toggleFavorite(uri)
        withContext(Dispatchers.Main) {
            notifyWeb(if (state) "أُضيف إلى المفضلة." else "أُزيل من المفضلة.")
            pushLibrary()
        }
    }

    private fun detachFromPlaybackQueue(uri: String) {
        val player = controller ?: return
        val index = (0 until player.mediaItemCount).firstOrNull { player.getMediaItemAt(it).mediaId == uri } ?: return
        if (player.currentMediaItem?.mediaId == uri) player.pause()
        player.removeMediaItem(index)
        if (player.mediaItemCount == 0) player.stop()
    }

    private fun moveToTrash(uri: String) = lifecycleScope.launch {
        // Pause/removal on Media3's application thread triggers the playback service's
        // ordered per-URI checkpoint. Do not write a second captured value here: a
        // delayed Activity write could otherwise overwrite a newer service checkpoint.
        withContext(Dispatchers.Main) {
            val player = controller
            if (player != null) {
                val index = (0 until player.mediaItemCount).firstOrNull { player.getMediaItemAt(it).mediaId == uri }
                if (index != null) {
                    if (player.currentMediaItem?.mediaId == uri) player.pause()
                    player.removeMediaItem(index)
                    if (player.mediaItemCount == 0) player.stop()
                }
            }
        }
        withContext(Dispatchers.IO) { repository.trash(uri) }
        if (preferences.getString(KEY_LAST_TRACK, null) == uri) preferences.edit().remove(KEY_LAST_TRACK).apply()
        withContext(Dispatchers.Main) {
            notifyWeb("نُقل الملف إلى سلة التطبيق مع الاحتفاظ بموضع الاستماع المحفوظ.")
            pushLibrary()
            pushTrash()
            pushPlayerState()
        }
    }

    private fun restoreTrack(uri: String) = lifecycleScope.launch(Dispatchers.IO) {
        repository.restore(uri)
        withContext(Dispatchers.Main) { notifyWeb("تمت استعادة الملف إلى المكتبة."); pushLibrary(); pushTrash() }
    }

    private fun shareTrack(uri: String) {
        val item = activeTracks.firstOrNull { it.uri == uri }
            ?: trashTracks.firstOrNull { it.uri == uri }
            ?: run { notifyWeb("لم أجد الملف المطلوب لمشاركته. حدّث المكتبة ثم حاول مجدداً."); return }
        runCatching {
            val streamUri = Uri.parse(item.uri)
            val mime = item.mimeType.takeIf { it.contains('/') } ?: "audio/*"
            val send = Intent(Intent.ACTION_SEND).apply {
                type = mime
                putExtra(Intent.EXTRA_STREAM, streamUri)
                putExtra(Intent.EXTRA_SUBJECT, item.title)
                clipData = ClipData.newUri(contentResolver, item.title, streamUri)
                addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
            }
            // ClipData is important on modern Android: it forwards the URI read grant
            // to chooser targets such as Quick Share and other compatible apps.
            val chooser = Intent.createChooser(send, "مشاركة الملف الصوتي").apply {
                clipData = send.clipData
                addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
            }
            startActivity(chooser)
        }.onFailure { error ->
            notifyWeb("تعذرت مشاركة الملف: ${error.localizedMessage ?: "تحقق من صلاحية قراءة الملف"}")
        }
    }

    private fun renameTrack(uri: String, rawTitle: String) {
        val title = rawTitle.trim().replace(Regex("[\\\\/:*?\"<>|]"), "_").take(140)
        if (title.isBlank()) { notifyWeb("اكتب اسماً صالحاً للملف."); return }
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
            runCatching {
                val request = MediaStore.createWriteRequest(contentResolver, listOf(Uri.parse(uri)))
                pendingOperation = PendingMediaOperation.Rename(uri, title)
                mediaWriteLauncher.launch(IntentSenderRequest.Builder(request.intentSender).build())
            }.onFailure { notifyWeb("تعذر طلب إذن تعديل اسم الملف: ${it.localizedMessage ?: "خطأ"}") }
        } else performRename(uri, title)
    }

    private fun performRename(uri: String, title: String) {
        lifecycleScope.launch(Dispatchers.IO) {
            val mediaUri = Uri.parse(uri)
            val oldName = contentResolver.query(mediaUri, arrayOf(MediaStore.Audio.Media.DISPLAY_NAME), null, null, null)?.use { c ->
                if (c.moveToFirst()) c.getString(0) else null
            }.orEmpty()
            val extension = oldName.substringAfterLast('.', "").takeIf { it.isNotBlank() }
            val normalized = if (extension != null && !title.endsWith(".$extension", true)) "$title.$extension" else title
            val result = try {
                val values = ContentValues().apply { put(MediaStore.Audio.Media.DISPLAY_NAME, normalized) }
                contentResolver.update(mediaUri, values, null, null)
            } catch (recoverable: RecoverableSecurityException) {
                withContext(Dispatchers.Main) {
                    pendingOperation = PendingMediaOperation.Rename(uri, title)
                    mediaWriteLauncher.launch(
                        IntentSenderRequest.Builder(recoverable.userAction.actionIntent.intentSender).build()
                    )
                }
                return@launch
            } catch (_: Exception) {
                -1
            }
            if (result > 0) repository.updateTitle(uri, title)
            withContext(Dispatchers.Main) {
                notifyWeb(if (result > 0) "تم تعديل اسم الملف." else "لم يسمح Android بتعديل الاسم؛ قد يحتاج هذا الملف موافقة النظام.")
                scanLibrary()
            }
        }
    }

    private fun requestPermanentDelete(uri: String) {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
            runCatching {
                val request = MediaStore.createDeleteRequest(contentResolver, listOf(Uri.parse(uri)))
                pendingOperation = PendingMediaOperation.Delete(uri)
                mediaWriteLauncher.launch(IntentSenderRequest.Builder(request.intentSender).build())
            }.onFailure { notifyWeb("تعذر طلب حذف الملف من Android: ${it.localizedMessage ?: "خطأ"}") }
        } else lifecycleScope.launch(Dispatchers.IO) {
            val deleted = try {
                contentResolver.delete(Uri.parse(uri), null, null) > 0
            } catch (recoverable: RecoverableSecurityException) {
                withContext(Dispatchers.Main) {
                    pendingOperation = PendingMediaOperation.Delete(uri)
                    mediaWriteLauncher.launch(
                        IntentSenderRequest.Builder(recoverable.userAction.actionIntent.intentSender).build()
                    )
                }
                return@launch
            } catch (_: Exception) { false }
            if (deleted) {
                withContext(Dispatchers.Main) { detachFromPlaybackQueue(uri) }
                repository.removeDatabaseRecord(uri)
            }
            withContext(Dispatchers.Main) {
                notifyWeb(if (deleted) "تم حذف الملف نهائياً." else "لم يسمح مزود الملفات بالحذف.")
                refreshNativeState()
            }
        }
    }

    private fun requestDeleteAllTrash() {
        val uris = trashTracks.map { it.uri }.distinct()
        if (uris.isEmpty()) { notifyWeb("سلة المهملات فارغة."); return }
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
            val batch = uris.take(2_000)
            runCatching {
                val request = MediaStore.createDeleteRequest(contentResolver, batch.map { Uri.parse(it) })
                pendingOperation = PendingMediaOperation.DeleteMany(batch)
                mediaWriteLauncher.launch(IntentSenderRequest.Builder(request.intentSender).build())
                if (uris.size > batch.size) notifyWeb("سيتم حذف أول 2000 ملف بعد الموافقة؛ أعد إفراغ السلة للدفعة المتبقية.")
            }.onFailure { notifyWeb("تعذر طلب حذف المجموعة من Android: ${it.localizedMessage ?: "خطأ"}") }
        } else lifecycleScope.launch(Dispatchers.IO) {
            val deletedUris = ArrayList<String>()
            uris.forEach { uri ->
                val success = runCatching { contentResolver.delete(Uri.parse(uri), null, null) > 0 }.getOrDefault(false)
                if (success) deletedUris += uri
            }
            if (deletedUris.isNotEmpty()) repository.removeDatabaseRecords(deletedUris)
            withContext(Dispatchers.Main) {
                notifyWeb("حُذف نهائياً ${deletedUris.size} ملفاً.")
                pushLibrary()
                pushTrash()
            }
        }
    }

    private fun removeDuplicates() {
        if (duplicateScanJob?.isActive == true) {
            notifyWeb("فحص المكررات جارٍ بالفعل؛ انتظر اكتماله قبل بدء فحص آخر.")
            return
        }
        duplicateScanJob = lifecycleScope.launch(Dispatchers.IO) {
            withContext(Dispatchers.Main) {
                callJs("window.onDuplicateScanState", "true")
                notifyWeb("بدأ فحص المكررات. ستتم مقارنة محتوى الملفات، مع تجاهل وسوم MP3 التعريفية فقط.")
            }
            try {
                val count = repository.removeExactDuplicates { done, total ->
                    if (done % 12 == 0 || done == total) {
                        runOnUiThread {
                            callJs("window.onDuplicateProgress", JSONObject().put("done", done).put("total", total).toString())
                        }
                    }
                }
                withContext(Dispatchers.Main) {
                    notifyWeb("انتهى الفحص: نُقلت $count نسخة صوتية مطابقة إلى سلة التطبيق. لم يُحذف أي ملف أصلي نهائياً.")
                    pushLibrary()
                    pushTrash()
                }
            } catch (cancelled: kotlinx.coroutines.CancellationException) {
                throw cancelled
            } catch (error: Exception) {
                withContext(Dispatchers.Main) {
                    notifyWeb("تعذر إكمال فحص المكررات: ${error.localizedMessage ?: "خطأ غير معروف"}")
                }
            } finally {
                withContext(Dispatchers.Main) {
                    callJs("window.onDuplicateScanState", "false")
                }
            }
        }
    }

    private fun encodeArtwork(uri: Uri): String? = runCatching {
        val bounds = BitmapFactory.Options().apply { inJustDecodeBounds = true }
        contentResolver.openInputStream(uri)?.use { BitmapFactory.decodeStream(it, null, bounds) }
        if (bounds.outWidth <= 0 || bounds.outHeight <= 0) return null
        var sample = 1
        while (bounds.outWidth / sample > 900 || bounds.outHeight / sample > 900) sample *= 2
        val options = BitmapFactory.Options().apply { inSampleSize = sample; inPreferredConfig = Bitmap.Config.RGB_565 }
        val bitmap = contentResolver.openInputStream(uri)?.use { BitmapFactory.decodeStream(it, null, options) } ?: return null
        val output = ByteArrayOutputStream()
        bitmap.compress(Bitmap.CompressFormat.JPEG, 82, output)
        bitmap.recycle()
        "data:image/jpeg;base64," + Base64.encodeToString(output.toByteArray(), Base64.NO_WRAP)
    }.getOrNull()

    private fun refreshNativeState() {
        pushPermissionState()
        pushLibrary()
        pushTrash()
        pushPlayerState()
    }

    private fun pushLibrary() {
        if (!pageReady) return
        val generation = ++libraryPushGeneration
        val snapshot = activeTracks.toList()
        lifecycleScope.launch(Dispatchers.Default) {
            val payload = JSONArray().apply { snapshot.forEach { put(it.toJson()) } }.toString()
            withContext(Dispatchers.Main) {
                if (pageReady && generation == libraryPushGeneration) {
                    callJs("window.onNativeLibrary", payload)
                }
            }
        }
    }

    private fun pushTrash() {
        if (!pageReady) return
        val generation = ++trashPushGeneration
        val snapshot = trashTracks.toList()
        lifecycleScope.launch(Dispatchers.Default) {
            val payload = JSONArray().apply { snapshot.forEach { put(it.toJson()) } }.toString()
            withContext(Dispatchers.Main) {
                if (pageReady && generation == trashPushGeneration) callJs("window.onNativeTrash", payload)
            }
        }
    }

    private fun pushPermissionState() {
        if (!pageReady) return
        val state = JSONObject()
            .put("audioGranted", hasAudioPermission())
            .put("askedOnce", getSharedPreferences(PERMISSIONS_PREFS, MODE_PRIVATE).getBoolean(KEY_ASKED_AUDIO_ONCE, false))
            .put("api", Build.VERSION.SDK_INT)
        callJs("window.onNativePermission", state.toString())
    }

    private fun pushPlayerState() {
        if (!pageReady) return
        val player = controller
        val uri = player?.currentMediaItem?.mediaId
        val state = JSONObject()
            .put("currentUri", uri ?: JSONObject.NULL)
            .put("positionMs", player?.currentPosition?.coerceAtLeast(0L) ?: 0L)
            .put("durationMs", player?.duration?.takeIf { it > 0L } ?: activeTracks.firstOrNull { it.uri == uri }?.durationMs ?: 0L)
            .put("playing", player?.isPlaying ?: false)
            .put("ready", player != null)
            .put("speed", speed.toDouble())
            .put("pitch", pitch.toDouble())
            .put("repeatOne", repeatOne)
            .put("muted", muted)
            .put("skipSeconds", preferences.getInt(KEY_SKIP_SECONDS, 20))
            .put("sleepEndAt", getSharedPreferences(VeloraPlaybackService.PREFS, MODE_PRIVATE).getLong(VeloraPlaybackService.KEY_SLEEP_END, 0L))
            .put("lastTrackUri", preferences.getString(KEY_LAST_TRACK, null) ?: JSONObject.NULL)
            .put("sort", preferences.getString(KEY_SORT, "newest"))
        if (artworkDirty) {
            state.put("artwork", artworkData ?: JSONObject.NULL)
            artworkDirty = false
        }
        callJs("window.onNativePlayerState", state.toString())
    }

    private fun callJs(functionName: String, json: String) {
        if (!pageReady || !::webView.isInitialized) return
        webView.post {
            webView.evaluateJavascript("$functionName($json)", null)
        }
    }

    private fun notifyWeb(message: String) {
        if (!pageReady) return
        callJs("window.onNativeMessage", JSONObject.quote(message))
    }

    private fun AudioTrack.toJson() = JSONObject()
        .put("uri", uri)
        .put("title", title)
        .put("durationMs", durationMs)
        .put("sizeBytes", sizeBytes)
        .put("dateAddedSec", dateAddedSec)
        .put("dateModifiedSec", dateModifiedSec)
        .put("relativePath", relativePath)
        .put("mimeType", mimeType)
        .put("lastPositionMs", lastPositionMs)
        .put("favorite", isFavorite)
        .put("trashReason", trashReason)
        .put("metadataDateMs", metadataDateMs ?: JSONObject.NULL)

    private fun openAppPermissionSettings() {
        startActivity(Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS).setData(Uri.fromParts("package", packageName, null)))
    }

    private inner class VeloraBridge {
        @JavascriptInterface fun play(uri: String, orderedQueueJson: String) = runOnUiThread { playTrack(uri, orderedQueueJson) }
        @JavascriptInterface fun togglePlayPause() = runOnUiThread { controller?.let { if (it.isPlaying) it.pause() else it.play(); pushPlayerState() } }
        @JavascriptInterface fun next() = runOnUiThread { controller?.seekToNextMediaItem() }
        @JavascriptInterface fun previous() = runOnUiThread { controller?.seekToPreviousMediaItem() }
        @JavascriptInterface fun seekTo(positionMs: String) = runOnUiThread { controller?.seekTo(positionMs.toLongOrNull()?.coerceAtLeast(0L) ?: 0L); pushPlayerState() }
        @JavascriptInterface fun seekBy(seconds: String) = runOnUiThread {
            val player = controller ?: return@runOnUiThread
            val delta = (seconds.toLongOrNull() ?: 0L).coerceIn(-86_400L, 86_400L) * 1_000L
            val max = player.duration.takeIf { it > 0L } ?: Long.MAX_VALUE
            val target = (player.currentPosition + delta).coerceIn(0L, max)
            player.seekTo(target)
            pushPlayerState()
        }
        @JavascriptInterface fun setSpeed(value: String) = runOnUiThread { this@MainActivity.setSpeed(value.toFloatOrNull() ?: 1f) }
        @JavascriptInterface fun setPitch(value: String) = runOnUiThread { this@MainActivity.setPitch(value.toFloatOrNull() ?: 1f) }
        @JavascriptInterface fun setRepeat(enabled: Boolean) = runOnUiThread { this@MainActivity.setRepeat(enabled) }
        @JavascriptInterface fun toggleMute() = runOnUiThread { this@MainActivity.toggleMute() }
        @JavascriptInterface fun setSkipSeconds(value: String) = runOnUiThread { this@MainActivity.setSkipSeconds(value.toIntOrNull() ?: 20) }
        @JavascriptInterface fun setSort(value: String) = runOnUiThread {
            val allowed = setOf("newest", "oldest", "modifiedNew", "modifiedOld", "metadataNew", "metadataOld", "downloads", "nameAsc", "nameDesc", "longest", "shortest", "biggest")
            if (value in allowed) preferences.edit().putString(KEY_SORT, value).apply()
            if (value == "metadataNew" || value == "metadataOld") this@MainActivity.refreshMetadataDates()
        }
        @JavascriptInterface fun refreshMetadataDates() { this@MainActivity.refreshMetadataDates() }
        @JavascriptInterface fun setSleepTimer(minutes: String) = runOnUiThread { this@MainActivity.setSleepTimer(minutes.toIntOrNull() ?: 0) }
        @JavascriptInterface fun cancelSleepTimer() = runOnUiThread { this@MainActivity.setSleepTimer(0) }
        @JavascriptInterface fun toggleFavorite(uri: String) { this@MainActivity.toggleFavorite(uri) }
        @JavascriptInterface fun moveToTrash(uri: String) { this@MainActivity.moveToTrash(uri) }
        @JavascriptInterface fun restore(uri: String) { this@MainActivity.restoreTrack(uri) }
        @JavascriptInterface fun share(uri: String) = runOnUiThread { shareTrack(uri) }
        @JavascriptInterface fun rename(uri: String, title: String) = runOnUiThread { renameTrack(uri, title) }
        @JavascriptInterface fun deletePermanently(uri: String) = runOnUiThread { requestPermanentDelete(uri) }
        @JavascriptInterface fun deleteAllTrash() = runOnUiThread { requestDeleteAllTrash() }
        @JavascriptInterface fun removeDuplicates() { this@MainActivity.removeDuplicates() }
        @JavascriptInterface fun refreshLibrary() = runOnUiThread { scanLibrary(force = true) }
        @JavascriptInterface fun requestAudioPermission() = runOnUiThread {
            if (hasAudioPermission()) scanLibrary(force = true) else {
                val asked = getSharedPreferences(PERMISSIONS_PREFS, MODE_PRIVATE).getBoolean(KEY_ASKED_AUDIO_ONCE, false)
                if (!asked) requestInitialPermissionOnce() else openAppPermissionSettings()
            }
        }
        @JavascriptInterface fun openPermissionSettings() = runOnUiThread { openAppPermissionSettings() }
        @JavascriptInterface fun selectArtwork() = runOnUiThread { artworkLauncher.launch("image/*") }
        @JavascriptInterface fun clearArtwork() = runOnUiThread {
            artworkData = null
            artworkDirty = true
            lifecycleScope.launch(Dispatchers.IO) { runCatching { File(filesDir, "velora-cover.jpg").delete() } }
            pushPlayerState()
        }
        @JavascriptInterface fun setFullScreen(enabled: Boolean) = runOnUiThread {
            val decor = window.decorView
            decor.systemUiVisibility = if (enabled) {
                android.view.View.SYSTEM_UI_FLAG_FULLSCREEN or
                    android.view.View.SYSTEM_UI_FLAG_HIDE_NAVIGATION or
                    android.view.View.SYSTEM_UI_FLAG_IMMERSIVE_STICKY
            } else 0
        }
    }


    override fun onBackPressed() {
        if (pageReady) {
            webView.evaluateJavascript("window.veloraBack ? window.veloraBack() : false") { handled ->
                if (handled != "true") super.onBackPressed()
            }
        } else super.onBackPressed()
    }

    override fun onDestroy() {
        uiHandler.removeCallbacksAndMessages(null)
        controller = null
        controllerFuture?.let { MediaController.releaseFuture(it) }
        if (::webView.isInitialized) webView.destroy()
        super.onDestroy()
    }

    companion object {
        private const val PREFS = "velora_preferences"
        private const val PERMISSIONS_PREFS = "velora_permissions"
        private const val KEY_ASKED_AUDIO_ONCE = "asked_audio_once"
        private const val KEY_SPEED = "playback_speed"
        private const val KEY_PITCH = "playback_pitch"
        private const val KEY_REPEAT = "repeat_one"
        private const val KEY_SKIP_SECONDS = "skip_seconds"
        private const val KEY_LAST_TRACK = "last_track_uri"
        private const val KEY_LAST_LIBRARY_SCAN = "last_library_scan_wall_ms"
        private const val KEY_SORT = "library_sort"
        private const val RESCAN_INTERVAL_MS = 5 * 60_000L
    }
}

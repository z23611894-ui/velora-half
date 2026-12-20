package com.velora.player.audio

import android.content.ContentUris
import android.content.Context
import android.media.MediaMetadataRetriever
import android.net.Uri
import android.os.Build
import android.provider.MediaStore
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.withContext
import kotlinx.coroutines.yield
import java.security.MessageDigest
import java.text.Normalizer
import java.text.SimpleDateFormat
import java.util.Locale
import kotlin.coroutines.coroutineContext

class AudioRepository(private val context: Context, private val dao: AudioDao) {
    val active: Flow<List<AudioTrack>> = dao.observeActive()
    val trash: Flow<List<AudioTrack>> = dao.observeTrash()

    suspend fun activeOnce(): List<AudioTrack> = dao.allOnce().filterNot { it.isTrashed }
    suspend fun allOnce(): List<AudioTrack> = dao.allOnce()

    /** Scans Android's shared audio collection. There is intentionally no file-import picker. */
    suspend fun scanDevice(): Int = withContext(Dispatchers.IO) {
        val previousRecords = dao.allOnce()
        val previous = previousRecords.associateBy { it.uri }
        val collection = MediaStore.Audio.Media.EXTERNAL_CONTENT_URI
        val projection = mutableListOf(
            MediaStore.Audio.Media._ID,
            MediaStore.Audio.Media.DISPLAY_NAME,
            MediaStore.Audio.Media.DURATION,
            MediaStore.Audio.Media.SIZE,
            MediaStore.Audio.Media.DATE_ADDED,
            MediaStore.Audio.Media.DATE_MODIFIED,
            MediaStore.Audio.Media.MIME_TYPE
        )
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            projection += MediaStore.Audio.Media.RELATIVE_PATH
        } else {
            @Suppress("DEPRECATION")
            projection += MediaStore.Audio.Media.DATA
        }

        val results = ArrayList<AudioTrack>(256)
        // A null cursor is a scan failure, not an empty library. Never prune saved
        // playback positions/favorites after a provider or permission error.
        val cursor = context.contentResolver.query(
            collection,
            projection.toTypedArray(),
            "${MediaStore.Audio.Media.IS_MUSIC} != 0 OR ${MediaStore.Audio.Media.DURATION} > 0",
            null,
            "${MediaStore.Audio.Media.DATE_ADDED} DESC"
        ) ?: error("تعذر فتح فهرس ملفات الصوت من Android")
        cursor.use { cursor ->
            val idCol = cursor.getColumnIndexOrThrow(MediaStore.Audio.Media._ID)
            val nameCol = cursor.getColumnIndexOrThrow(MediaStore.Audio.Media.DISPLAY_NAME)
            val durationCol = cursor.getColumnIndexOrThrow(MediaStore.Audio.Media.DURATION)
            val sizeCol = cursor.getColumnIndexOrThrow(MediaStore.Audio.Media.SIZE)
            val addedCol = cursor.getColumnIndexOrThrow(MediaStore.Audio.Media.DATE_ADDED)
            val modifiedCol = cursor.getColumnIndexOrThrow(MediaStore.Audio.Media.DATE_MODIFIED)
            val mimeCol = cursor.getColumnIndex(MediaStore.Audio.Media.MIME_TYPE)
            val pathCol = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                cursor.getColumnIndex(MediaStore.Audio.Media.RELATIVE_PATH)
            } else {
                @Suppress("DEPRECATION")
                cursor.getColumnIndex(MediaStore.Audio.Media.DATA)
            }

            while (cursor.moveToNext()) {
                val id = cursor.getLong(idCol)
                val uri = ContentUris.withAppendedId(collection, id).toString()
                val old = previous[uri]
                val originalName = cursor.getString(nameCol) ?: "Audio"
                val title = originalName.substringBeforeLast('.', originalName).ifBlank { originalName }
                val rawPath = if (pathCol >= 0) cursor.getString(pathCol).orEmpty() else ""
                val relativePath = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                    rawPath
                } else {
                    rawPath.substringBeforeLast('/', "")
                }
                results += AudioTrack(
                    uri = uri,
                    title = title,
                    durationMs = cursor.getLong(durationCol).coerceAtLeast(0L),
                    sizeBytes = cursor.getLong(sizeCol).coerceAtLeast(0L),
                    dateAddedSec = cursor.getLong(addedCol),
                    dateModifiedSec = cursor.getLong(modifiedCol),
                    relativePath = relativePath,
                    mimeType = if (mimeCol >= 0) cursor.getString(mimeCol).orEmpty() else "audio/*",
                    lastPositionMs = old?.lastPositionMs ?: 0L,
                    isFavorite = old?.isFavorite ?: false,
                    isTrashed = old?.isTrashed ?: false,
                    trashReason = old?.trashReason.orEmpty(),
                    metadataDateMs = old?.metadataDateMs,
                    metadataChecked = old?.metadataChecked ?: false
                )
            }
        }
        // MediaStore can transiently return an empty cursor while the media index or
        // permission state is changing. Keep the last durable Room library in that case;
        // an empty scan is not proof that the user's audio files were deleted.
        if (results.isEmpty() && previousRecords.any { !it.isTrashed }) {
            return@withContext previousRecords.count { !it.isTrashed }
        }

        // Write only rows whose library metadata changed. Playback checkpoints live
        // in track_positions, so a one-second position save cannot invalidate this Flow.
        val changed = results.filter { fresh ->
            val old = previous[fresh.uri]
            old == null || !old.sameLibraryMetadata(fresh)
        }
        if (changed.isNotEmpty()) dao.upsertAll(changed)

        val foundUris = results.asSequence().map { it.uri }.toHashSet()
        val removedUris = previousRecords.asSequence()
            .filter { !it.isTrashed && it.uri !in foundUris }
            .map { it.uri }
            .toList()
        if (removedUris.isNotEmpty()) dao.deleteTracksAndPositions(removedUris)
        results.size
    }

    private fun AudioTrack.sameLibraryMetadata(other: AudioTrack): Boolean =
        title == other.title && durationMs == other.durationMs && sizeBytes == other.sizeBytes &&
            dateAddedSec == other.dateAddedSec && dateModifiedSec == other.dateModifiedSec &&
            relativePath == other.relativePath && mimeType == other.mimeType &&
            isFavorite == other.isFavorite && isTrashed == other.isTrashed &&
            trashReason == other.trashReason && metadataDateMs == other.metadataDateMs &&
            metadataChecked == other.metadataChecked

    /** Merge saved checkpoints into a library snapshot only on content changes. */
    suspend fun attachSavedPositions(items: List<AudioTrack>): List<AudioTrack> = withContext(Dispatchers.IO) {
        val positions = dao.allPositions().associate { it.uri to it.positionMs }
        items.map { track -> track.copy(lastPositionMs = positions[track.uri] ?: track.lastPositionMs) }
    }

    suspend fun positionFor(uri: String): Long = withContext(Dispatchers.IO) {
        (dao.positionFor(uri) ?: dao.byUri(uri)?.lastPositionMs ?: 0L).coerceAtLeast(0L)
    }

    suspend fun savePosition(uri: String, positionMs: Long) {
        dao.upsertPosition(
            TrackPosition(uri, positionMs.coerceAtLeast(0L), System.currentTimeMillis())
        )
    }

    suspend fun toggleFavorite(uri: String): Boolean {
        val item = dao.byUri(uri) ?: return false
        val next = !item.isFavorite
        dao.updateFavorite(uri, next)
        return next
    }

    suspend fun trash(uri: String, reason: String = "نُقل إلى سلة التطبيق") {
        dao.moveToTrash(uri, reason)
    }

    suspend fun restore(uri: String) = dao.restore(uri)
    suspend fun removeDatabaseRecord(uri: String) {
        dao.deleteTracksAndPositions(listOf(uri))
    }

    suspend fun removeDatabaseRecords(uris: List<String>) {
        if (uris.isNotEmpty()) dao.deleteTracksAndPositions(uris)
    }

    suspend fun updateTitle(uri: String, title: String) = dao.updateTitle(uri, title)

    suspend fun fillMissingMetadataDates(): Int = withContext(Dispatchers.IO) {
        val pending = dao.allOnce().filter { !it.isTrashed && !it.metadataChecked }
        val updates = ArrayList<TrackMetadataDate>(pending.size)
        for ((index, item) in pending.withIndex()) {
            coroutineContext.ensureActive()
            updates += TrackMetadataDate(item.uri, readMetadataDate(item.uri))
            if ((index + 1) % 8 == 0) yield()
        }
        if (updates.isNotEmpty()) dao.updateMetadataDates(updates)
        updates.size
    }

    private fun readMetadataDate(uri: String): Long? {
        val retriever = MediaMetadataRetriever()
        return try {
            retriever.setDataSource(context, Uri.parse(uri))
            parseDate(retriever.extractMetadata(MediaMetadataRetriever.METADATA_KEY_DATE))
        } catch (_: Exception) {
            null
        } finally {
            runCatching { retriever.release() }
        }
    }

    /**
     * Finds byte-identical files and MP3 files whose audio frames are identical even
     * when their ID3 tags differ. A candidate is moved to the in-app trash only after
     * its complete normalized audio payload fingerprint matches another file.
     */
    suspend fun removeExactDuplicates(onProgress: (Int, Int) -> Unit = { _, _ -> }): Int = withContext(Dispatchers.IO) {
        val active = dao.allOnce().filter { !it.isTrashed && it.sizeBytes > 0L }
        if (active.isEmpty()) {
            onProgress(0, 0)
            return@withContext 0
        }

        val candidates = LinkedHashMap<String, AudioTrack>()
        // Fast path for exact file copies, regardless of their display names.
        active.groupBy { it.sizeBytes }.values.filter { it.size > 1 }
            .flatten().forEach { candidates[it.uri] = it }

        // MP3 copies often differ only in ID3 title/artist/cover tags, changing the
        // total file size. Same normalized filename + near-identical duration is a
        // safe candidate filter; the complete audio-frame hash makes the decision.
        // First compare a short audio prefix for every MP3, after skipping ID3v2.
        // This finds copies whose filenames/titles were changed without hashing the
        // entire library. Duration is a second cheap filter; full SHA-256 below is
        // still required before anything is classified as a duplicate.
        val prefixGroups = HashMap<String, MutableList<AudioTrack>>()
        val mp3Tracks = active.filter { isMp3(it) && it.durationMs > 0L }
        mp3Tracks.forEachIndexed { index, track ->
            coroutineContext.ensureActive()
            val prefix = mp3AudioPrefixSha256(track)
            if (prefix != null) prefixGroups.getOrPut(prefix) { ArrayList() }.add(track)
            if ((index + 1) % 16 == 0) yield()
        }
        for (group in prefixGroups.values.filter { it.size > 1 }) {
            val sorted = group.sortedBy { it.durationMs }
            for (i in sorted.indices) {
                var j = i + 1
                while (j < sorted.size && sorted[j].durationMs - sorted[i].durationMs <= 1_500L) {
                    candidates[sorted[i].uri] = sorted[i]
                    candidates[sorted[j].uri] = sorted[j]
                    j++
                }
            }
        }

        // Retain a title-based fallback for copies whose first frames differ slightly
        // but keep the same title and almost the same duration.
        val mp3Groups = mp3Tracks.groupBy { normalizeTrackTitle(it.title) }.filterKeys { it.length >= 3 }
        for (group in mp3Groups.values) {
            val sorted = group.sortedBy { it.durationMs }
            for (i in sorted.indices) {
                var j = i + 1
                while (j < sorted.size && sorted[j].durationMs - sorted[i].durationMs <= 1_500L) {
                    candidates[sorted[i].uri] = sorted[i]
                    candidates[sorted[j].uri] = sorted[j]
                    j++
                }
            }
        }

        val candidateList = candidates.values.sortedWith(
            compareBy<AudioTrack> { it.dateAddedSec }.thenBy { it.uri }
        )
        val fingerprintOwners = HashMap<String, String>()
        val duplicateUris = LinkedHashSet<String>()
        onProgress(0, candidateList.size)

        candidateList.forEachIndexed { index, track ->
            coroutineContext.ensureActive()
            val fingerprint = audioPayloadSha256(track)
            if (fingerprint != null) {
                val family = if (isMp3(track)) "mp3" else track.mimeType.lowercase(Locale.US)
                val key = "$family:$fingerprint"
                val owner = fingerprintOwners.putIfAbsent(key, track.uri)
                if (owner != null) duplicateUris.add(track.uri)
            }
            if ((index + 1) % 4 == 0 || index == candidateList.lastIndex) {
                onProgress(index + 1, candidateList.size)
                yield()
            }
        }

        coroutineContext.ensureActive()
        if (duplicateUris.isNotEmpty()) {
            dao.moveTracksToTrash(duplicateUris.toList(), "نسخة صوتية مطابقة تماماً بعد تجاهل وسوم MP3")
        }
        duplicateUris.size
    }

    private fun isMp3(track: AudioTrack): Boolean =
        track.mimeType.equals("audio/mpeg", ignoreCase = true) ||
            track.mimeType.equals("audio/mp3", ignoreCase = true)

    private fun normalizeTrackTitle(value: String): String {
        val decomposed = Normalizer.normalize(value, Normalizer.Form.NFD)
        return decomposed
            .replace(Regex("[\\u064B-\\u065F\\u0670\\u0640]"), "")
            .lowercase(Locale.ROOT)
            .replace(Regex("[^\\p{L}\\p{N}]"), "")
    }

    /**
     * Fast candidate fingerprint: first 64 KiB of MP3 frame data after ID3v2.
     * It is only used to select likely duplicates; full normalized SHA-256 remains
     * the final proof, so this prefix cannot cause false-positive removals.
     */
    private suspend fun mp3AudioPrefixSha256(track: AudioTrack): String? {
        return try {
            val source = context.contentResolver.openInputStream(Uri.parse(track.uri)) ?: return null
            source.buffered(16 * 1024).use { stream ->
                val header = ByteArray(10)
                var headerCount = 0
                while (headerCount < header.size) {
                    val count = stream.read(header, headerCount, header.size - headerCount)
                    if (count < 0) break
                    if (count > 0) headerCount += count
                }
                val hasId3v2 = headerCount == 10 &&
                    header[0] == 'I'.code.toByte() && header[1] == 'D'.code.toByte() && header[2] == '3'.code.toByte()
                val prefix = ByteArray(64 * 1024)
                var count = 0
                if (!hasId3v2 && headerCount > 0) {
                    header.copyInto(prefix, destinationOffset = 0, startIndex = 0, endIndex = headerCount)
                    count = headerCount
                } else if (hasId3v2) {
                    val tagBodyLength = ((header[6].toInt() and 0x7f).toLong() shl 21) or
                        ((header[7].toInt() and 0x7f).toLong() shl 14) or
                        ((header[8].toInt() and 0x7f).toLong() shl 7) or
                        (header[9].toInt() and 0x7f).toLong()
                    if (tagBodyLength > track.sizeBytes.coerceAtLeast(0L)) return null
                    var remaining = tagBodyLength
                    while (remaining > 0L) {
                        coroutineContext.ensureActive()
                        val skipped = stream.skip(remaining)
                        if (skipped > 0L) remaining -= skipped
                        else {
                            if (stream.read() < 0) return null
                            remaining--
                        }
                    }
                }
                while (count < prefix.size) {
                    coroutineContext.ensureActive()
                    val read = stream.read(prefix, count, prefix.size - count)
                    if (read < 0) break
                    if (read > 0) count += read
                }
                if (count < 4 * 1024) return null
                MessageDigest.getInstance("SHA-256").digest(prefix.copyOf(count))
                    .joinToString("") { "%02x".format(Locale.US, it) }
            }
        } catch (cancelled: kotlinx.coroutines.CancellationException) {
            throw cancelled
        } catch (_: Exception) {
            null
        }
    }

    /** Hashes complete file bytes; for MP3 only, ID3v2 header and trailing ID3v1 tag are excluded. */
    private suspend fun audioPayloadSha256(track: AudioTrack): String? {
        return try {
            val digest = MessageDigest.getInstance("SHA-256")
            val source = context.contentResolver.openInputStream(Uri.parse(track.uri)) ?: return null
            source.buffered(64 * 1024).use { stream ->
                val isMp3File = isMp3(track)
                val header = ByteArray(10)
                var headerCount = 0
                while (headerCount < header.size) {
                    val count = stream.read(header, headerCount, header.size - headerCount)
                    if (count < 0) break
                    if (count > 0) headerCount += count
                }

                var skipId3Body = 0L
                val hasId3v2 = isMp3File && headerCount == 10 &&
                    header[0] == 'I'.code.toByte() && header[1] == 'D'.code.toByte() && header[2] == '3'.code.toByte()
                if (hasId3v2) {
                    // ID3 sync-safe 28-bit length (header bytes 6..9).
                    skipId3Body = ((header[6].toInt() and 0x7f).toLong() shl 21) or
                        ((header[7].toInt() and 0x7f).toLong() shl 14) or
                        ((header[8].toInt() and 0x7f).toLong() shl 7) or
                        (header[9].toInt() and 0x7f).toLong()
                    if (skipId3Body < 0L || skipId3Body > track.sizeBytes.coerceAtLeast(0L)) return null
                    var remaining = skipId3Body
                    while (remaining > 0L) {
                        coroutineContext.ensureActive()
                        val skipped = stream.skip(remaining)
                        if (skipped > 0L) remaining -= skipped
                        else {
                            if (stream.read() < 0) return null
                            remaining--
                        }
                    }
                }

                // Keep the final 128 bytes pending so an MP3 ID3v1 footer can be
                // excluded without loading the audio file into memory.
                val tail = ByteArray(128)
                var tailCount = 0
                var tailStart = 0
                val output = ByteArray(64 * 1024)
                var outputCount = 0
                var hashedByteCount = 0L
                fun feed(bytes: ByteArray, offset: Int, length: Int) {
                    for (i in offset until offset + length) {
                        val value = bytes[i]
                        if (tailCount < tail.size) {
                            tail[(tailStart + tailCount) % tail.size] = value
                            tailCount++
                        } else {
                            output[outputCount++] = tail[tailStart]
                            tail[tailStart] = value
                            tailStart = (tailStart + 1) % tail.size
                            if (outputCount == output.size) {
                                digest.update(output, 0, outputCount)
                                hashedByteCount += outputCount
                                outputCount = 0
                            }
                        }
                    }
                }
                if (!hasId3v2 && headerCount > 0) feed(header, 0, headerCount)

                val buffer = ByteArray(64 * 1024)
                while (true) {
                    coroutineContext.ensureActive()
                    val read = stream.read(buffer)
                    if (read < 0) break
                    if (read > 0) feed(buffer, 0, read)
                }
                if (outputCount > 0) {
                    digest.update(output, 0, outputCount)
                    hashedByteCount += outputCount
                }

                val hasId3v1 = isMp3File && tailCount == 128 &&
                    tail[tailStart] == 'T'.code.toByte() &&
                    tail[(tailStart + 1) % 128] == 'A'.code.toByte() &&
                    tail[(tailStart + 2) % 128] == 'G'.code.toByte()
                if (!hasId3v1 && tailCount > 0) {
                    val orderedTail = ByteArray(tailCount)
                    for (i in 0 until tailCount) orderedTail[i] = tail[(tailStart + i) % 128]
                    digest.update(orderedTail)
                    hashedByteCount += orderedTail.size
                }
                // Empty/malformed tag-only MP3 files must never all compare equal
                // merely because their normalized audio payload is empty.
                if (hashedByteCount <= 0L) return null
            }
            digest.digest().joinToString("") { "%02x".format(Locale.US, it) }
        } catch (cancelled: kotlinx.coroutines.CancellationException) {
            throw cancelled
        } catch (_: Exception) {
            null
        }
    }

    private fun parseDate(raw: String?): Long? {
        if (raw.isNullOrBlank()) return null
        val formats = listOf("yyyy-MM-dd'T'HH:mm:ss", "yyyy-MM-dd", "yyyyMMdd'T'HHmmss", "yyyy")
        for (pattern in formats) {
            val parsed = runCatching {
                SimpleDateFormat(pattern, Locale.US).apply { isLenient = false }
                    .parse(raw.take(pattern.length))?.time
            }.getOrNull()
            if (parsed != null) return parsed
        }
        return null
    }
}

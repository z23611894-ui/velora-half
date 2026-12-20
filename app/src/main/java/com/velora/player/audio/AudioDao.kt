package com.velora.player.audio

import androidx.room.Dao
import androidx.room.Insert
import androidx.room.OnConflictStrategy
import androidx.room.Query
import androidx.room.Transaction
import kotlinx.coroutines.flow.Flow

@Dao
interface AudioDao {
    @Query("SELECT * FROM audio_tracks WHERE isTrashed = 0 ORDER BY dateAddedSec DESC")
    fun observeActive(): Flow<List<AudioTrack>>

    @Query("SELECT * FROM audio_tracks WHERE isTrashed = 1 ORDER BY dateAddedSec DESC")
    fun observeTrash(): Flow<List<AudioTrack>>

    @Query("SELECT * FROM audio_tracks")
    suspend fun allOnce(): List<AudioTrack>

    @Query("SELECT * FROM audio_tracks WHERE uri = :uri LIMIT 1")
    suspend fun byUri(uri: String): AudioTrack?

    @Insert(onConflict = OnConflictStrategy.REPLACE)
    suspend fun upsertAll(items: List<AudioTrack>)

    @Insert(onConflict = OnConflictStrategy.REPLACE)
    suspend fun upsertPosition(position: TrackPosition)

    @Insert(onConflict = OnConflictStrategy.REPLACE)
    suspend fun upsertPositions(positions: List<TrackPosition>)

    @Query("SELECT positionMs FROM track_positions WHERE uri = :uri LIMIT 1")
    suspend fun positionFor(uri: String): Long?

    @Query("SELECT * FROM track_positions")
    suspend fun allPositions(): List<TrackPosition>

    @Query("DELETE FROM track_positions WHERE uri = :uri")
    suspend fun deletePosition(uri: String)

    @Query("UPDATE audio_tracks SET isFavorite = :favorite WHERE uri = :uri")
    suspend fun updateFavorite(uri: String, favorite: Boolean)

    @Query("UPDATE audio_tracks SET title = :title WHERE uri = :uri")
    suspend fun updateTitle(uri: String, title: String)

    @Query("UPDATE audio_tracks SET isTrashed = 1, trashReason = :reason WHERE uri = :uri")
    suspend fun moveToTrash(uri: String, reason: String)

    @Query("UPDATE audio_tracks SET isTrashed = 0, trashReason = '' WHERE uri = :uri")
    suspend fun restore(uri: String)

    @Query("UPDATE audio_tracks SET isTrashed = 1, trashReason = :reason WHERE uri IN (:uris)")
    suspend fun moveToTrashBatch(uris: List<String>, reason: String)

    @Transaction
    suspend fun moveTracksToTrash(uris: List<String>, reason: String) {
        uris.chunked(500).forEach { moveToTrashBatch(it, reason) }
    }

    @Query("DELETE FROM audio_tracks WHERE uri = :uri")
    suspend fun deleteRecord(uri: String)

    @Query("DELETE FROM audio_tracks WHERE uri IN (:uris)")
    suspend fun deleteRecordsBatch(uris: List<String>)

    @Query("DELETE FROM track_positions WHERE uri IN (:uris)")
    suspend fun deletePositionsBatch(uris: List<String>)

    @Transaction
    suspend fun deleteTracksAndPositions(uris: List<String>) {
        uris.distinct().chunked(500).forEach { chunk ->
            deleteRecordsBatch(chunk)
            deletePositionsBatch(chunk)
        }
    }

    @Query("UPDATE audio_tracks SET metadataDateMs = :dateMs, metadataChecked = 1 WHERE uri = :uri")
    suspend fun updateMetadataDate(uri: String, dateMs: Long?)

    @Transaction
    suspend fun updateMetadataDates(updates: List<TrackMetadataDate>) {
        updates.chunked(400).forEach { chunk ->
            chunk.forEach { updateMetadataDate(it.uri, it.dateMs) }
        }
    }
}

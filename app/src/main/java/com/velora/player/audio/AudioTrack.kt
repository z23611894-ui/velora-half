package com.velora.player.audio

import androidx.room.Entity
import androidx.room.PrimaryKey

@Entity(tableName = "audio_tracks")
data class AudioTrack(
    @PrimaryKey val uri: String,
    val title: String,
    val durationMs: Long,
    val sizeBytes: Long,
    val dateAddedSec: Long,
    val dateModifiedSec: Long,
    val relativePath: String,
    val mimeType: String,
    val lastPositionMs: Long = 0L,
    val isFavorite: Boolean = false,
    val isTrashed: Boolean = false,
    val trashReason: String = "",
    val metadataDateMs: Long? = null,
    val metadataChecked: Boolean = false
)

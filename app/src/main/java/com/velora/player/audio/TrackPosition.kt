package com.velora.player.audio

import androidx.room.Entity
import androidx.room.PrimaryKey

/** Per-track playback checkpoint, isolated from the library table so progress writes
 * never invalidate/reload the complete audio-library Flow. */
@Entity(tableName = "track_positions")
data class TrackPosition(
    @PrimaryKey val uri: String,
    val positionMs: Long,
    val updatedAtMs: Long
)

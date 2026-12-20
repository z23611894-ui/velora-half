package com.velora.player.audio

/** One metadata-date update batched with other updates in a single Room transaction. */
data class TrackMetadataDate(val uri: String, val dateMs: Long?)

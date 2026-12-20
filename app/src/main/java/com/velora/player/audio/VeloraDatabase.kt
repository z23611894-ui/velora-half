package com.velora.player.audio

import android.content.Context
import androidx.room.Database
import androidx.room.Room
import androidx.room.RoomDatabase
import androidx.room.migration.Migration
import androidx.sqlite.db.SupportSQLiteDatabase

@Database(
    entities = [AudioTrack::class, TrackPosition::class],
    version = 2,
    exportSchema = false
)
abstract class VeloraDatabase : RoomDatabase() {
    abstract fun audioDao(): AudioDao

    companion object {
        private val MIGRATION_1_2 = object : Migration(1, 2) {
            override fun migrate(db: SupportSQLiteDatabase) {
                db.execSQL(
                    "CREATE TABLE IF NOT EXISTS `track_positions` (" +
                        "`uri` TEXT NOT NULL, " +
                        "`positionMs` INTEGER NOT NULL, " +
                        "`updatedAtMs` INTEGER NOT NULL, " +
                        "PRIMARY KEY(`uri`))"
                )
                // Preserve every checkpoint stored by version 1 before switching tables.
                db.execSQL(
                    "INSERT OR REPLACE INTO track_positions(uri, positionMs, updatedAtMs) " +
                        "SELECT uri, lastPositionMs, 0 FROM audio_tracks WHERE lastPositionMs > 0"
                )
            }
        }

        @Volatile private var instance: VeloraDatabase? = null

        fun get(context: Context): VeloraDatabase = instance ?: synchronized(this) {
            instance ?: Room.databaseBuilder(
                context.applicationContext,
                VeloraDatabase::class.java,
                "velora_library.db"
            ).addMigrations(MIGRATION_1_2)
                .build().also { instance = it }
        }
    }
}

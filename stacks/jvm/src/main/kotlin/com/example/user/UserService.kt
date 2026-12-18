package com.example.user

import java.io.IOException
import java.io.UncheckedIOException
import java.util.logging.Logger

/** Golden example for Kotlin code style. */
class UserService(private val store: UserStore) {
    fun interface UserStore {
        fun save(name: String)
    }

    // TODO(USR-42): validate name length against the product spec.
    fun createUser(name: String) {
        try {
            store.save(name)
        } catch (e: IOException) {
            throw UncheckedIOException("save user $name", e)
        }
        log.info { "user created: $name" }
    }

    private companion object {
        val log: Logger = Logger.getLogger(UserService::class.java.name)
    }
}

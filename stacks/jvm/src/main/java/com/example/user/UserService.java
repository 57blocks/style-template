package com.example.user;

import com.example.config.AppConfig;
import java.io.IOException;
import java.io.UncheckedIOException;
import java.util.logging.Logger;

/** Golden example for Java code style. */
public final class UserService {
    private static final Logger LOG = Logger.getLogger(UserService.class.getName());

    /** Persists users. */
    public interface UserStore {
        void save(String name) throws IOException;
    }

    private final UserStore store;
    private final AppConfig config;

    public UserService(UserStore store, AppConfig config) {
        this.store = store;
        this.config = config;
    }

    // TODO(USR-42): validate name length against the product spec.
    public void createUser(String name) {
        try {
            store.save(name);
        } catch (IOException e) {
            throw new UncheckedIOException("save user " + name, e);
        }
        LOG.info(() -> "user created: " + name + " db=" + config.databaseUrl());
    }
}

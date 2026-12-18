package com.example.config;

/** The only class that reads the environment (STY-007). */
public record AppConfig(String databaseUrl) {
    public static AppConfig load() {
        String url = System.getenv("DATABASE_URL");
        if (url == null) {
            throw new IllegalStateException("DATABASE_URL is not set");
        }
        return new AppConfig(url);
    }
}

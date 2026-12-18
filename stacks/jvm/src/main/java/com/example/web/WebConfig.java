package com.example.web;

import org.springframework.context.annotation.Configuration;
import org.springframework.web.servlet.HandlerInterceptor;
import org.springframework.web.servlet.config.annotation.InterceptorRegistry;
import org.springframework.web.servlet.config.annotation.WebMvcConfigurer;

/** Puts {@link CallerInterceptor} in front of every handler (BE-017). Tests use the same list. */
@Configuration
public class WebConfig implements WebMvcConfigurer {
    /** The interceptors every request goes through, in order. */
    public static HandlerInterceptor[] interceptors() {
        return new HandlerInterceptor[] {new CallerInterceptor()};
    }

    @Override
    public void addInterceptors(InterceptorRegistry registry) {
        for (HandlerInterceptor interceptor : interceptors()) {
            registry.addInterceptor(interceptor);
        }
    }
}

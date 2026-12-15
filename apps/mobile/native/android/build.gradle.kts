// Top-level build file where you can add configuration options common to all sub-projects/modules.

buildscript {
    repositories {
        // 国内镜像优先（官方源保留作回退）
        maven("https://maven.aliyun.com/repository/google")
        maven("https://maven.aliyun.com/repository/central")
        // google()  # 镜像回退（国内网络下官方源超时，先纯镜像构建）
        // mavenCentral()  # 镜像回退
    }
    dependencies {
        classpath("com.android.tools.build:gradle:8.13.0")
        classpath("com.google.gms:google-services:4.4.4")
        classpath("org.jetbrains.kotlin:kotlin-gradle-plugin:2.2.20")

        // NOTE: Do not place your application dependencies here; they belong
        // in the individual module build.gradle files
    }
}

apply(from = "variables.gradle")

allprojects {
    repositories {
        // 国内镜像优先（官方源保留作回退）
        maven("https://maven.aliyun.com/repository/google")
        maven("https://maven.aliyun.com/repository/central")
        // google()  # 镜像回退（国内网络下官方源超时，先纯镜像构建）
        // mavenCentral()  # 镜像回退
    }
}

tasks.register<Delete>("clean") {
    delete(rootProject.layout.buildDirectory)
}
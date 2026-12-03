# OTA over CAN: CMake helpers for board applications and bootloaders.
#
#   include(${CMAKE_CURRENT_LIST_DIR}/Drivers/common/ota/ota.cmake)
#
#   ota_add_app(${CMAKE_PROJECT_NAME})          # application: enter/ping hook (ota_app + STM32 glue)
#   ota_add_bootloader(${CMAKE_PROJECT_NAME})   # bootloader:  core + STM32 runner + flash back-end
#
# The STM32 family (G4/H5/L5/U5) is picked from the HAL headers already on the
# target's include path, so all family back-ends are added and only the
# matching one compiles to code.

set(OTA_DIR ${CMAKE_CURRENT_LIST_DIR})

set(OTA_PORT_COMMON_SOURCES
    ${OTA_DIR}/port/ota_stm32_common.c
)

function(_ota_add_includes target)
    target_include_directories(${target} PRIVATE
        ${OTA_DIR}
        ${OTA_DIR}/boards
        ${OTA_DIR}/port
    )
endfunction()

function(ota_add_app target)
    target_sources(${target} PRIVATE
        ${OTA_DIR}/ota_app.c
        ${OTA_PORT_COMMON_SOURCES}
        ${OTA_DIR}/port/ota_app_stm32.c
    )
    _ota_add_includes(${target})
    # The app starts behind the bootloader, often not on a 4 KB boundary (G4: 0x08006800).
    # Without this, ld pulls the first load segment down to the 4 KB page and loads the ELF
    # header there: flashing the .elf (CubeProgrammer, debugger) then writes that header into
    # the OTA meta page. --nmagic turns page alignment off; the .bin is the same either way.
    target_link_options(${target} PRIVATE "LINKER:--nmagic")
    # Keep the OTA_IMAGE_TAG_DEFINE() record under --gc-sections (nothing references it;
    # the host tool reads it from the .bin). No error if the app does not define it.
    target_link_options(${target} PRIVATE "LINKER:--undefined=ota_image_tag")
    # Raw image for OTA next to the .elf (<name>.bin), rebuilt with every link so it can
    # never be older than the .elf. The VS Code extension and ota_flash.py look for it there.
    add_custom_command(TARGET ${target} POST_BUILD
        COMMAND ${CMAKE_OBJCOPY} -O binary $<TARGET_FILE:${target}>
                $<TARGET_FILE_DIR:${target}>/$<TARGET_FILE_BASE_NAME:${target}>.bin
        COMMENT "OTA image $<TARGET_FILE_BASE_NAME:${target}>.bin"
        VERBATIM)
endfunction()

function(ota_add_bootloader target)
    target_sources(${target} PRIVATE
        ${OTA_DIR}/ota_boot.c
        ${OTA_DIR}/ota_crc32.c
        ${OTA_PORT_COMMON_SOURCES}
        ${OTA_DIR}/port/ota_bootloader_stm32.c
        ${OTA_DIR}/port/ota_flash_stm32g4.c
        ${OTA_DIR}/port/ota_flash_stm32h5.c
        ${OTA_DIR}/port/ota_flash_stm32l5.c
        ${OTA_DIR}/port/ota_flash_stm32u5.c
    )
    _ota_add_includes(${target})
endfunction()

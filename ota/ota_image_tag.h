#ifndef INC_OTA_IMAGE_TAG_H
#define INC_OTA_IMAGE_TAG_H

/*
 * OTA image tag: a 32-byte record in the application's flash image that says
 * which node the image is built for.
 *
 * Several boards share the same app address (ECU, Dashboard, Telemetry all
 * start at 0x08008000), so the vector-table check alone cannot stop an ECU
 * image from being flashed onto the Dashboard. The host tool
 * (ota/tools/ota_flash.py) searches the .bin for this record before it
 * touches the node and refuses an image whose node ID does not match.
 * The bootloader does not read it; images without a tag still flash, with a
 * warning (or are refused with --require-tag).
 *
 * Use, once per application, at file scope after the board header:
 *
 *   #include "ota_board_ecu.h"
 *   #include "ota_image_tag.h"
 *   OTA_IMAGE_TAG_DEFINE();
 *
 * ota_add_app() links with --undefined=ota_image_tag, which keeps the record
 * under --gc-sections even though no code reads it.
 */

#include <stdint.h>
#include "ota_protocol.h"

#define OTA_IMAGE_TAG_VERSION       1U
#define OTA_IMAGE_TAG_MAGIC_LEN     8U      /* "ARTTUOTA", not NUL-terminated */
#define OTA_IMAGE_TAG_BOARD_LEN     16U     /* NUL-padded board name          */

/**
 * @brief Image identity record, searched for by the host tool.
 *
 * Layout mirrored by IMAGE_TAG_FORMAT in ota_flash.py ("<8sBBBB16sI").
 */
typedef struct {
    char     magic[OTA_IMAGE_TAG_MAGIC_LEN];   /**< 'A','R','T','T','U','O','T','A'    */
    uint8_t  tag_version;                      /**< OTA_IMAGE_TAG_VERSION              */
    uint8_t  node_id;                          /**< OTA_NODE_*, the node this image is for */
    uint8_t  protocol_version;                 /**< OTA_PROTOCOL_VERSION at build time */
    uint8_t  reserved0;                        /**< 0                                  */
    char     board[OTA_IMAGE_TAG_BOARD_LEN];   /**< OTA_BOARD_NAME, for messages       */
    uint32_t reserved1;                        /**< 0                                  */
} ota_image_tag_t;

_Static_assert(sizeof(ota_image_tag_t) == 32U, "ota_image_tag_t layout must match ota_flash.py");

/*
 * Defines the exported const record ota_image_tag. Needs OTA_BOARD_NODE_ID and
 * OTA_BOARD_NAME from the board header (Gateway/GI: OTA_BOARD_NODE_ID defined
 * by the app before the include, so each side's build gets its own tag).
 * Exported rather than static so the linker's --undefined can keep it.
 */
#define OTA_IMAGE_TAG_DEFINE()                                                  \
    __attribute__((used)) const ota_image_tag_t ota_image_tag = {               \
        .magic            = { 'A', 'R', 'T', 'T', 'U', 'O', 'T', 'A' },         \
        .tag_version      = (uint8_t)OTA_IMAGE_TAG_VERSION,                     \
        .node_id          = (uint8_t)(OTA_BOARD_NODE_ID),                       \
        .protocol_version = (uint8_t)OTA_PROTOCOL_VERSION,                      \
        .reserved0        = 0U,                                                 \
        .board            = OTA_BOARD_NAME,                                     \
        .reserved1        = 0U,                                                 \
    }

#endif /* INC_OTA_IMAGE_TAG_H */

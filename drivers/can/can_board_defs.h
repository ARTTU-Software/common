#ifndef INC_CAN_BOARD_DEFS_H
#define INC_CAN_BOARD_DEFS_H

#include "can_signal_defs.h"

/* Generated from MAIN_DBC.dbc. Do not edit by hand. */

typedef struct {
    can_msg_GF_Wheel_Sensors_t GF_Wheel_Sensors;
    can_msg_GF_Misc_Sensors_t GF_Misc_Sensors;
    can_msg_GF_Strain_Sensors_t GF_Strain_Sensors;
    can_msg_GF_Software_Status_t GF_Software_Status;
    can_msg_GF_Calibration_Values_t GF_Calibration_Values;
    can_msg_GF_OTA_Rsp_t GF_OTA_Rsp;
} can_board_Gateway_Front_t;

typedef struct {
    can_msg_GR_Wheel_Sensors_t GR_Wheel_Sensors;
    can_msg_GR_Misc_Sensors_t GR_Misc_Sensors;
    can_msg_GR_Liquid_Sensors_t GR_Liquid_Sensors;
    can_msg_GR_Software_Status_t GR_Software_Status;
    can_msg_GR_OTA_Rsp_t GR_OTA_Rsp;
} can_board_Gateway_Rear_t;

typedef struct {
    can_msg_BM_Battery_Status_t BM_Battery_Status;
    can_msg_BM_Charger_Status_t BM_Charger_Status;
    can_msg_BM_Vehicle_Status_t BM_Vehicle_Status;
    can_msg_BM_Inverter_Command_t BM_Inverter_Command;
    can_msg_BM_Rear_Buzzer_t BM_Rear_Buzzer;
    can_msg_BM_TC_Command_t BM_TC_Command;
    can_msg_BM_Settings_Reply_t BM_Settings_Reply;
} can_board_BMS_Master_t;

typedef struct {
    can_msg_GIL_Inv_Data_1_t GIL_Inv_Data_1;
    can_msg_GIL_Inv_Data_2_t GIL_Inv_Data_2;
    can_msg_GIL_Software_Status_t GIL_Software_Status;
    can_msg_GIL_OTA_Rsp_t GIL_OTA_Rsp;
} can_board_GI_Left_t;

typedef struct {
    can_msg_GIR_Inv_Data_1_t GIR_Inv_Data_1;
    can_msg_GIR_Inv_Data_2_t GIR_Inv_Data_2;
    can_msg_GIR_Software_Status_t GIR_Software_Status;
    can_msg_GIR_OTA_Rsp_t GIR_OTA_Rsp;
} can_board_GI_Right_t;

typedef struct {
    can_msg_DASH_Inputs_t DASH_Inputs;
    can_msg_DASH_PID_Tune_1_t DASH_PID_Tune_1;
    can_msg_DASH_PID_Tune_2_t DASH_PID_Tune_2;
    can_msg_DASH_OTA_Rsp_t DASH_OTA_Rsp;
} can_board_Dashboard_t;

typedef struct {
    can_msg_GPS_Angles_t GPS_Angles;
    can_msg_Lap_Completed_t Lap_Completed;
    can_msg_TELEM_OTA_Rsp_t TELEM_OTA_Rsp;
} can_board_Telemetry_t;

typedef struct {
    can_msg_SBG_ECAN_MSG_STATUS_03_t SBG_ECAN_MSG_STATUS_03;
    can_msg_SBG_ECAN_MSG_UTC_1_t SBG_ECAN_MSG_UTC_1;
    can_msg_SBG_ECAN_MSG_IMU_ACCEL_t SBG_ECAN_MSG_IMU_ACCEL;
    can_msg_SBG_ECAN_MSG_IMU_GYRO_t SBG_ECAN_MSG_IMU_GYRO;
    can_msg_SBG_ECAN_MSG_EKF_EULER_t SBG_ECAN_MSG_EKF_EULER;
    can_msg_SBG_ECAN_MSG_EKF_POS_t SBG_ECAN_MSG_EKF_POS;
    can_msg_SBG_ECAN_MSG_EKF_ALTITUDE_t SBG_ECAN_MSG_EKF_ALTITUDE;
    can_msg_SBG_ECAN_MSG_EKF_VEL_NED_t SBG_ECAN_MSG_EKF_VEL_NED;
    can_msg_SBG_ECAN_MSG_EKF_VEL_BODY_t SBG_ECAN_MSG_EKF_VEL_BODY;
    can_msg_SBG_ECAN_MSG_GPS1_POS_INFO_t SBG_ECAN_MSG_GPS1_POS_INFO;
    can_msg_SBG_ECAN_MSG_GPS1_POS_ALT_t SBG_ECAN_MSG_GPS1_POS_ALT;
} can_board_INS_t;

typedef struct {
    can_msg_PRG_Bootloader_t PRG_Bootloader;
    can_msg_PRG_Inverter_t PRG_Inverter;
    can_msg_BM_Settings_Request_t BM_Settings_Request;
    can_msg_PRG_OTA_BM_Cmd_t PRG_OTA_BM_Cmd;
    can_msg_PRG_OTA_BM_Data_t PRG_OTA_BM_Data;
    can_msg_PRG_OTA_GF_Cmd_t PRG_OTA_GF_Cmd;
    can_msg_PRG_OTA_GF_Data_t PRG_OTA_GF_Data;
    can_msg_PRG_OTA_GR_Cmd_t PRG_OTA_GR_Cmd;
    can_msg_PRG_OTA_GR_Data_t PRG_OTA_GR_Data;
    can_msg_PRG_OTA_GIL_Cmd_t PRG_OTA_GIL_Cmd;
    can_msg_PRG_OTA_GIL_Data_t PRG_OTA_GIL_Data;
    can_msg_PRG_OTA_GIR_Cmd_t PRG_OTA_GIR_Cmd;
    can_msg_PRG_OTA_GIR_Data_t PRG_OTA_GIR_Data;
    can_msg_PRG_OTA_DASH_Cmd_t PRG_OTA_DASH_Cmd;
    can_msg_PRG_OTA_DASH_Data_t PRG_OTA_DASH_Data;
    can_msg_PRG_OTA_TELEM_Cmd_t PRG_OTA_TELEM_Cmd;
    can_msg_PRG_OTA_TELEM_Data_t PRG_OTA_TELEM_Data;
    can_msg_PRG_OTA_PDM_Cmd_t PRG_OTA_PDM_Cmd;
    can_msg_PRG_OTA_PDM_Data_t PRG_OTA_PDM_Data;
    can_msg_PRG_OTA_TT_Cmd_t PRG_OTA_TT_Cmd;
    can_msg_PRG_OTA_TT_Data_t PRG_OTA_TT_Data;
} can_board_Programming_t;

typedef struct {
    can_msg_PDM_Currents_U3_t PDM_Currents_U3;
    can_msg_PDM_Currents_U4_t PDM_Currents_U4;
    can_msg_PDM_Currents_U5_t PDM_Currents_U5;
    can_msg_PDM_Current_Sum_t PDM_Current_Sum;
    can_msg_PDM_Status_t PDM_Status;
    can_msg_PDM_Driver_Temps_t PDM_Driver_Temps;
    can_msg_PDM_OTA_Rsp_t PDM_OTA_Rsp;
} can_board_PDM_t;

typedef struct {
    can_msg_TTRL_Temperature_t TTRL_Temperature;
    can_msg_TTRR_Temperature_t TTRR_Temperature;
    can_msg_TTFL_Temperature_t TTFL_Temperature;
    can_msg_TTFR_Temperature_t TTFR_Temperature;
} can_board_Tyre_Temp_t;

#endif /* INC_CAN_BOARD_DEFS_H */
